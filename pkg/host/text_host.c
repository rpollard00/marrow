#include "host_internal.h"

#include <fontconfig/fontconfig.h>
#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_TRUETYPE_TABLES_H
#include <hb-ft.h>
#include <hb.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#define BP_FONT_CACHE       96u
#define BP_GLYPH_BITS       14u
#define BP_GLYPH_CAP        (1u << BP_GLYPH_BITS)
#define BP_SHAPE_INIT_CAP   4096u
#define BP_SHAPE_SETS       128u
#define BP_SHAPE_WAYS       4u
#define BP_SHAPE_CAP        (BP_SHAPE_SETS * BP_SHAPE_WAYS)
#define BP_SHAPE_MAX_BYTES  512u
#define BP_SHAPE_MAX_GLYPHS 256u
#define BP_PATH_CAP         1024u
#define BP_GLYPH_MAX_PX     (BP_ATLAS_DIM - 3u)
#define BP_SINGLE_BIN_PX    128u
#define BP_FALLBACK_SLOT    BP_FACE_SLOTS

typedef struct {
    char path[BP_PATH_CAP];
    int index;
    bool set;
} BpFaceFile;

typedef struct {
    uint32_t key;
    FT_Face ft;
    hb_font_t *hb;
    float ascent_px;
    float descent_px;
    float line_px;
    float cap_px;
    uint64_t last_use;
    bool used;
} BpSizedFont;

typedef struct {
    uint64_t key;
    uint16_t x, y, w, h;
    int16_t bx, by;
    bool used;
} BpGlyphEntry;

typedef struct {
    uint32_t gid;
    uint32_t cluster;
    float adv, dx, dy;
    bool fb;
    bool blank;
} BpShaped;

typedef struct {
    uint64_t hash;
    uint64_t last_use;
    uint32_t font_key;
    uint32_t fb_key;
    uint32_t byte_len;
    uint32_t glyph_count;
    float width_px;
    void *buf;
    bool used;
} BpShapeEntry;

struct BpText {
    FT_Library ft;
    float scale;
    BpFaceFile faces[BP_FACE_SLOTS];
    BpFaceFile fallback;
    BpSizedFont fonts[BP_FONT_CACHE];
    uint64_t clock;
    BpGlyphEntry glyphs[BP_GLYPH_CAP];
    uint8_t *atlas;
    uint32_t shelf_x, shelf_y, shelf_h;
    uint32_t dirty_y0, dirty_y1;
    bool atlas_full;
    hb_buffer_t *buf;
    BpShaped *shaped;
    uint32_t shaped_cap;
    BpShapeEntry shapes[BP_SHAPE_CAP];
};

static inline float bp_srgb_to_lin_u8(uint8_t c) {
    float s = (float)c / 255.0f;
    return s <= 0.04045f ? s / 12.92f : powf((s + 0.055f) / 1.055f, 2.4f);
}

static inline int bp_fc_weight(uint32_t w) {
    return w == 0 ? FC_WEIGHT_REGULAR : (w == 1 ? FC_WEIGHT_MEDIUM : (w == 2 ? FC_WEIGHT_SEMIBOLD : FC_WEIGHT_BOLD));
}

static uint32_t bp_utf8_scalar_at(const uint8_t *s, uint32_t len, uint32_t pos) {
    if (pos >= len) return 0;
    uint8_t b0 = s[pos];
    if (b0 < 0x80u) return b0;
    if ((b0 & 0xE0u) == 0xC0u && pos + 1 < len) {
        return ((uint32_t)(b0 & 0x1Fu) << 6) | (uint32_t)(s[pos + 1] & 0x3Fu);
    }
    if ((b0 & 0xF0u) == 0xE0u && pos + 2 < len) {
        return ((uint32_t)(b0 & 0x0Fu) << 12) | ((uint32_t)(s[pos + 1] & 0x3Fu) << 6) |
               (uint32_t)(s[pos + 2] & 0x3Fu);
    }
    if ((b0 & 0xF8u) == 0xF0u && pos + 3 < len) {
        return ((uint32_t)(b0 & 0x07u) << 18) | ((uint32_t)(s[pos + 1] & 0x3Fu) << 12) |
               ((uint32_t)(s[pos + 2] & 0x3Fu) << 6) | (uint32_t)(s[pos + 3] & 0x3Fu);
    }
    return 0xFFFDu;
}

static bool bp_fc_name_matches(FcPattern *m, const char *object, const char *want) {
    FcChar8 *got = NULL;
    for (int i = 0; FcPatternGetString(m, object, i, &got) == FcResultMatch; i++) {
        if (got && strcasecmp((const char *)got, want) == 0) return true;
    }
    return false;
}

static bool bp_fc_copy_file(FcPattern *m, BpFaceFile *out) {
    FcChar8 *file = NULL;
    int face_ix = 0;
    if (FcPatternGetString(m, FC_FILE, 0, &file) != FcResultMatch || !file) return false;
    if (FcPatternGetInteger(m, FC_INDEX, 0, &face_ix) != FcResultMatch) face_ix = 0;
    if (face_ix < 0) return false;
    int nw = snprintf(out->path, sizeof(out->path), "%s", (const char *)file);
    if (nw <= 0 || (size_t)nw >= sizeof(out->path)) return false;
    out->index = face_ix;
    out->set = true;
    return true;
}

static bool bp_fc_find_family(const char *name, int weight, bool exact, BpFaceFile *out) {
    FcPattern *pat = FcPatternBuild(NULL, FC_FAMILY, FcTypeString, (const FcChar8 *)name,
                                    FC_WEIGHT, FcTypeInteger, weight, (char *)NULL);
    if (!pat) return false;
    FcConfigSubstitute(NULL, pat, FcMatchPattern);
    FcDefaultSubstitute(pat);
    FcResult res = FcResultNoMatch;
    FcPattern *m = FcFontMatch(NULL, pat, &res);
    bool ok = res == FcResultMatch && m != NULL &&
              (!exact || bp_fc_name_matches(m, FC_FAMILY, name)) &&
              bp_fc_copy_file(m, out);
    if (m) FcPatternDestroy(m);
    FcPatternDestroy(pat);
    return ok;
}

static bool bp_fc_resolve_name(const char *name, int weight, BpFaceFile *out) {
    static const char *const generics[] = { "monospace", "sans-serif", "serif", "system-ui" };
    for (size_t i = 0; i < 4u; i++) {
        if (strcasecmp(name, generics[i]) == 0) {
            return bp_fc_find_family(generics[i], weight, false, out);
        }
    }
    if (bp_fc_find_family(name, weight, true, out)) return true;
    FcPattern *pat = FcPatternBuild(NULL, FC_POSTSCRIPT_NAME, FcTypeString, (const FcChar8 *)name, (char *)NULL);
    if (!pat) return false;
#ifdef FC_VARIABLE
    FcPatternAddBool(pat, FC_VARIABLE, FcFalse);
#endif
    FcDefaultSubstitute(pat);
    FcResult res = FcResultNoMatch;
    FcPattern *m = FcFontMatch(NULL, pat, &res);
    bool ok = res == FcResultMatch && m != NULL &&
              bp_fc_name_matches(m, FC_POSTSCRIPT_NAME, name) &&
              bp_fc_copy_file(m, out);
    if (m) FcPatternDestroy(m);
    FcPatternDestroy(pat);
    return ok;
}

static void bp_hb_shape_utf8(hb_font_t *hb, FT_Face ft, hb_buffer_t *buf, const uint8_t *s, uint32_t len) {
    static const hb_feature_t k_fixed_features[2] = {
        { HB_TAG('l', 'i', 'g', 'a'), 0u, HB_FEATURE_GLOBAL_START, HB_FEATURE_GLOBAL_END },
        { HB_TAG('c', 'l', 'i', 'g'), 0u, HB_FEATURE_GLOBAL_START, HB_FEATURE_GLOBAL_END },
    };
    hb_buffer_clear_contents(buf);
    hb_buffer_set_cluster_level(buf, HB_BUFFER_CLUSTER_LEVEL_MONOTONE_CHARACTERS);
    int hb_len = len > 0x7FFFFFFFu ? 0x7FFFFFFF : (int)len;
    hb_buffer_add_utf8(buf, (const char *)s, hb_len, 0, hb_len);
    hb_buffer_guess_segment_properties(buf);
    bool fixed = ft != NULL && FT_IS_FIXED_WIDTH(ft);
    hb_shape(hb, buf, fixed ? k_fixed_features : NULL, fixed ? 2u : 0u);
}

static void bp_forget_glyphs(BpText *t) {
    memset(t->glyphs, 0, sizeof(t->glyphs));
    memset(t->atlas, 0, (size_t)BP_ATLAS_DIM * BP_ATLAS_DIM);
    t->shelf_x = 1; t->shelf_y = 1; t->shelf_h = 0;
    t->dirty_y0 = 0; t->dirty_y1 = BP_ATLAS_DIM;
    t->atlas_full = false;
}

static void bp_forget_shapes(BpText *t) {
    for (uint32_t i = 0; i < BP_SHAPE_CAP; i++) free(t->shapes[i].buf);
    memset(t->shapes, 0, sizeof(t->shapes));
}

static void bp_drop_font(BpSizedFont *f) {
    if (f->hb) hb_font_destroy(f->hb);
    if (f->ft) FT_Done_Face(f->ft);
    memset(f, 0, sizeof(*f));
}

BpText *bp_text_create(float scale) {
    BpText *t = calloc(1, sizeof(BpText));
    if (!t) return NULL;
    t->atlas = calloc((size_t)BP_ATLAS_DIM * BP_ATLAS_DIM, 1);
    t->buf = hb_buffer_create();
    if (!t->atlas || !hb_buffer_allocation_successful(t->buf) || FT_Init_FreeType(&t->ft) != 0 || !FcInit()) {
        bp_text_destroy(t);
        return NULL;
    }
    t->scale = (isfinite(scale) && scale >= 0.25f) ? scale : 1.0f;
    for (uint32_t w = 0; w < 4; w++) bp_fc_find_family("sans-serif", bp_fc_weight(w), false, &t->faces[w]);
    bp_fc_find_family("monospace", FC_WEIGHT_REGULAR, false, &t->faces[BP_FACE_MONO]);
    bp_fc_find_family("sans-serif", FC_WEIGHT_LIGHT, false, &t->faces[BP_FACE_LIGHT]);
    bp_fc_find_family("monospace", FC_WEIGHT_REGULAR, false, &t->faces[BP_FACE_TABULAR_MONO]);
    if (!bp_fc_find_family("DejaVu Sans", FC_WEIGHT_REGULAR, true, &t->fallback) &&
        !bp_fc_find_family("Noto Sans", FC_WEIGHT_REGULAR, true, &t->fallback)) {
        t->fallback = t->faces[0];
    }
    if (!t->faces[0].set) {
        bp_text_destroy(t);
        return NULL;
    }
    bp_forget_glyphs(t);
    return t;
}

void bp_text_destroy(BpText *t) {
    if (!t) return;
    for (uint32_t i = 0; i < BP_FONT_CACHE; i++) {
        if (t->fonts[i].used) bp_drop_font(&t->fonts[i]);
    }
    if (t->buf) hb_buffer_destroy(t->buf);
    if (t->ft) FT_Done_FreeType(t->ft);
    free(t->shaped);
    free(t->atlas);
    bp_forget_shapes(t);
    free(t);
}

void bp_text_set_scale(BpText *t, float scale) {
    if (!t || !isfinite(scale) || scale < 0.25f || scale == t->scale) return;
    t->scale = scale;
    for (uint32_t i = 0; i < BP_FONT_CACHE; i++) {
        if (t->fonts[i].used) bp_drop_font(&t->fonts[i]);
    }
    t->atlas_full = true;
    bp_forget_shapes(t);
}

bool bp_text_begin_frame(BpText *t) {
    if (!t || !t->atlas_full) return false;
    bp_forget_glyphs(t);
    return true;
}

bool bp_text_register_face(BpText *t, uint32_t face, const uint8_t *spec, uint64_t spec_len, uint32_t weight) {
    if (!t || face < BP_FACE_USER || face >= BP_FACE_SLOTS || !spec || spec_len == 0 || spec_len >= BP_PATH_CAP) return false;
    if (memchr(spec, 0, (size_t)spec_len) != NULL) return false;
    char name[BP_PATH_CAP];
    memcpy(name, spec, (size_t)spec_len);
    name[spec_len] = '\0';
    BpFaceFile found = { .set = false };
    if (memchr(name, '/', (size_t)spec_len)) {
        FT_Face probe = NULL;
        if (FT_New_Face(t->ft, name, 0, &probe) == 0) {
            FT_Done_Face(probe);
            snprintf(found.path, sizeof(found.path), "%s", name);
            found.set = true;
        }
    } else {
        bp_fc_resolve_name(name, bp_fc_weight(weight > 3 ? 3 : weight), &found);
    }
    for (uint32_t i = 0; i < BP_FONT_CACHE; i++) {
        if (t->fonts[i].used && (t->fonts[i].key >> 16) == face) bp_drop_font(&t->fonts[i]);
    }
    t->atlas_full = true;
    bp_forget_shapes(t);
    t->faces[face] = found;
    return found.set;
}

static BpSizedFont *bp_get_font(BpText *t, uint32_t slot, uint16_t size_milli) {
    if (!t || size_milli == 0u) return NULL;
    const BpFaceFile *ff;
    if (slot == BP_FALLBACK_SLOT) {
        ff = &t->fallback;
    } else {
        if (slot >= BP_FACE_SLOTS || !t->faces[slot].set) slot = 0;
        ff = &t->faces[slot];
    }
    if (!ff->set) return NULL;
    float pt = (float)size_milli / 64.0f;
    if (pt < 6.0f) pt = 6.0f;
    float q4 = roundf(pt * t->scale * 4.0f);
    uint32_t px_q4 = q4 < 24.0f ? 24u : (q4 > 65535.0f ? 65535u : (uint32_t)q4);
    uint32_t key = (slot << 16) | px_q4;
    uint32_t free_ix = BP_FONT_CACHE, cold = BP_FONT_CACHE;
    for (uint32_t i = 0; i < BP_FONT_CACHE; i++) {
        BpSizedFont *f = &t->fonts[i];
        if (f->used && f->key == key) { f->last_use = ++t->clock; return f; }
        if (!f->used) { if (free_ix == BP_FONT_CACHE) free_ix = i; }
        else if (cold == BP_FONT_CACHE || f->last_use < t->fonts[cold].last_use) cold = i;
    }
    BpSizedFont *f = &t->fonts[free_ix < BP_FONT_CACHE ? free_ix : cold];
    if (f->used) bp_drop_font(f);
    FT_Face face = NULL;
    if (FT_New_Face(t->ft, ff->path, ff->index, &face) != 0) return NULL;
    if (FT_Set_Char_Size(face, 0, (FT_F26Dot6)(px_q4 * 16u), 72, 72) != 0) {
        FT_Done_Face(face);
        return NULL;
    }
    hb_font_t *hb = hb_ft_font_create_referenced(face);
    if (!hb) { FT_Done_Face(face); return NULL; }
    f->key = key;
    f->ft = face;
    f->hb = hb;
    f->ascent_px = (float)face->size->metrics.ascender / 64.0f;
    f->descent_px = -(float)face->size->metrics.descender / 64.0f;
    f->line_px = fmaxf((float)face->size->metrics.height / 64.0f, f->ascent_px + f->descent_px);
    float cap_px = 0.0f;
    const TT_OS2 *os2 = (const TT_OS2 *)FT_Get_Sfnt_Table(face, FT_SFNT_OS2);
    if (os2 && os2->version >= 2u && os2->version != 0xFFFFu && os2->sCapHeight > 0 && face->units_per_EM > 0u) {
        cap_px = (float)FT_MulFix(os2->sCapHeight, face->size->metrics.y_scale) / 64.0f;
    }
    if (!(cap_px > 0.0f)) {
        FT_UInt h_gid = FT_Get_Char_Index(face, 'H');
        if (h_gid != 0u && FT_Load_Glyph(face, h_gid, FT_LOAD_DEFAULT | FT_LOAD_TARGET_LIGHT) == 0) {
            cap_px = face->glyph->metrics.horiBearingY > 0
                ? (float)face->glyph->metrics.horiBearingY / 64.0f
                : (float)face->glyph->metrics.height / 64.0f;
        }
    }
    f->cap_px = cap_px > 0.0f ? cap_px : 0.0f;
    f->last_use = ++t->clock;
    f->used = true;
    return f;
}

static const BpGlyphEntry *bp_raster(BpText *t, BpSizedFont *f, uint32_t gid, uint32_t subbin) {
    uint64_t key = ((uint64_t)f->key << 26) | ((uint64_t)(gid & 0xFFFFFFu) << 2) | (uint64_t)(subbin & 3u);
    uint32_t home = (uint32_t)((key * 0x9E3779B97F4A7C15uLL) >> (64u - BP_GLYPH_BITS));
    uint32_t ix = BP_GLYPH_CAP;
    for (uint32_t probe = 0; probe < 64u; probe++) {
        uint32_t i = (home + probe) & (BP_GLYPH_CAP - 1u);
        if (!t->glyphs[i].used) { ix = i; break; }
        if (t->glyphs[i].key == key) return &t->glyphs[i];
    }
    if (ix == BP_GLYPH_CAP) { t->atlas_full = true; return NULL; }
    BpGlyphEntry *e = &t->glyphs[ix];
    FT_Vector delta = { (FT_Pos)(subbin * 16u), 0 };
    FT_Set_Transform(f->ft, NULL, &delta);
    FT_Error err = FT_Load_Glyph(f->ft, gid, FT_LOAD_DEFAULT | FT_LOAD_TARGET_LIGHT);
    if (!err) err = FT_Render_Glyph(f->ft->glyph, FT_RENDER_MODE_NORMAL);
    FT_Set_Transform(f->ft, NULL, NULL);
    const FT_Bitmap *bm = &f->ft->glyph->bitmap;
    uint32_t gw = err ? 0u : bm->width;
    uint32_t gh = err ? 0u : bm->rows;
    size_t stride = bm->pitch >= 0 ? (size_t)bm->pitch : (size_t)(-(ptrdiff_t)bm->pitch);
    FT_Int bl = err ? 0 : f->ft->glyph->bitmap_left;
    FT_Int bt = err ? 0 : f->ft->glyph->bitmap_top;
    if (gw == 0 || gh == 0 || gw > BP_GLYPH_MAX_PX || gh > BP_GLYPH_MAX_PX ||
        bl < INT16_MIN || bl > INT16_MAX || bt < INT16_MIN || bt > INT16_MAX ||
        !bm->buffer || stride < gw || bm->pixel_mode != FT_PIXEL_MODE_GRAY) {
        *e = (BpGlyphEntry){ .key = key, .used = true };
        return e;
    }
    uint32_t ax = t->shelf_x, ay = t->shelf_y, sh = t->shelf_h;
    if (ax + gw + 1u >= BP_ATLAS_DIM) { ax = 1u; ay += sh + 1u; sh = 0u; }
    if (ay + gh + 1u >= BP_ATLAS_DIM) { t->atlas_full = true; return NULL; }
    for (uint32_t r = 0; r < gh; r++) {
        size_t row = (size_t)(bm->pitch >= 0 ? r : gh - 1u - r) * stride;
        memcpy(t->atlas + (size_t)(ay + r) * BP_ATLAS_DIM + ax, bm->buffer + row, gw);
    }
    t->shelf_x = ax + gw + 1u;
    t->shelf_y = ay;
    t->shelf_h = gh > sh ? gh : sh;
    if (ay < t->dirty_y0) t->dirty_y0 = ay;
    if (ay + gh > t->dirty_y1) t->dirty_y1 = ay + gh;
    *e = (BpGlyphEntry){
        .key = key, .x = (uint16_t)ax, .y = (uint16_t)ay, .w = (uint16_t)gw, .h = (uint16_t)gh,
        .bx = (int16_t)bl, .by = (int16_t)bt, .used = true,
    };
    return e;
}

static uint64_t bp_hash_shape(uint32_t font_key, uint32_t fb_key, const uint8_t *s, uint32_t len) {
    uint64_t h = 0xcbf29ce484222325uLL;
    uint64_t hdr = ((uint64_t)font_key << 32) | (uint64_t)fb_key;
    for (uint32_t b = 0; b < 8u; b++) h = (h ^ ((hdr >> (b * 8u)) & 0xFFuLL)) * 0x00000100000001b3uLL;
    for (uint32_t b = 0; b < 4u; b++) h = (h ^ (((uint64_t)len >> (b * 8u)) & 0xFFuLL)) * 0x00000100000001b3uLL;
    for (uint32_t i = 0; i < len; i++) h = (h ^ (uint64_t)s[i]) * 0x00000100000001b3uLL;
    h = (h ^ (h >> 30)) * 0xbf58476d1ce4e5b9uLL;
    h = (h ^ (h >> 27)) * 0x94d049bb133111ebuLL;
    return h ^ (h >> 31);
}

static uint32_t bp_ensure_shaped(BpText *t, uint32_t need) {
    if (need <= t->shaped_cap) return need;
    uint32_t next = t->shaped_cap ? t->shaped_cap : BP_SHAPE_INIT_CAP;
    while (next < need) next = next > UINT32_MAX / 2u ? need : next * 2u;
    BpShaped *grown = realloc(t->shaped, (size_t)next * sizeof(BpShaped));
    if (!grown) return t->shaped_cap;
    t->shaped = grown;
    t->shaped_cap = next;
    return need;
}

static uint32_t bp_shape(BpText *t, BpSizedFont *f, BpSizedFont *fb,
                         const uint8_t *s, uint32_t len, float *width_px, const BpShaped **out_glyphs) {
    if (!s || len == 0u) { *width_px = 0.0f; *out_glyphs = t->shaped; return 0u; }
    uint32_t fb_key = fb ? fb->key : 0u;
    bool cacheable = len <= BP_SHAPE_MAX_BYTES;
    uint64_t key_hash = 0;
    BpShapeEntry *victim = NULL;
    if (cacheable) {
        key_hash = bp_hash_shape(f->key, fb_key, s, len);
        BpShapeEntry *set = &t->shapes[(key_hash & (BP_SHAPE_SETS - 1u)) * BP_SHAPE_WAYS];
        for (uint32_t way = 0; way < BP_SHAPE_WAYS; way++) {
            const uint8_t *eb = set[way].buf ? ((const uint8_t *)set[way].buf + (size_t)set[way].glyph_count * sizeof(BpShaped)) : NULL;
            if (set[way].used && set[way].hash == key_hash && set[way].font_key == f->key &&
                set[way].fb_key == fb_key && set[way].byte_len == len && eb && memcmp(eb, s, len) == 0) {
                set[way].last_use = ++t->clock;
                *width_px = set[way].width_px;
                *out_glyphs = set[way].glyph_count ? (const BpShaped *)set[way].buf : t->shaped;
                return set[way].glyph_count;
            }
            if (!set[way].used) { if (!victim || victim->used) victim = &set[way]; }
            else if (!victim || (victim->used && set[way].last_use < victim->last_use)) victim = &set[way];
        }
    }
    bp_hb_shape_utf8(f->hb, f->ft, t->buf, s, len);
    unsigned int count = 0;
    const hb_glyph_info_t *info = hb_buffer_get_glyph_infos(t->buf, &count);
    const hb_glyph_position_t *pos = hb_buffer_get_glyph_positions(t->buf, &count);
    uint32_t n = bp_ensure_shaped(t, (uint32_t)count);
    float w = 0.0f;
    for (uint32_t i = 0; i < n; i++) {
        BpShaped g = {
            .gid = info[i].codepoint, .cluster = info[i].cluster,
            .adv = (float)pos[i].x_advance / 64.0f,
            .dx = (float)pos[i].x_offset / 64.0f, .dy = (float)pos[i].y_offset / 64.0f,
        };
        uint8_t ch = g.cluster < len ? s[g.cluster] : 0u;
        if (ch == '\t' || ch == '\r' || ch == '\n') {
            float adv = 0.0f;
            if (ch == '\t') {
                hb_codepoint_t sg = 0;
                hb_font_t *shb = f->hb;
                if (!hb_font_get_nominal_glyph(shb, ' ', &sg) && fb) {
                    shb = fb->hb;
                    if (!hb_font_get_nominal_glyph(shb, ' ', &sg)) sg = 0;
                }
                if (sg != 0) adv = (float)hb_font_get_glyph_h_advance(shb, sg) / 64.0f;
            }
            g = (BpShaped){ .cluster = g.cluster, .adv = adv, .blank = true };
        } else if (g.gid == 0 && fb) {
            FT_UInt fg = FT_Get_Char_Index(fb->ft, bp_utf8_scalar_at(s, len, g.cluster));
            if (fg && FT_Load_Glyph(fb->ft, fg, FT_LOAD_DEFAULT | FT_LOAD_TARGET_LIGHT) == 0) {
                g = (BpShaped){ .gid = fg, .cluster = g.cluster, .adv = (float)fb->ft->glyph->advance.x / 64.0f, .fb = true };
            }
        }
        t->shaped[i] = g;
        w += g.adv;
    }
    *width_px = w;
    if (cacheable && victim && count <= BP_SHAPE_MAX_GLYPHS && n == count) {
        size_t gb = (size_t)n * sizeof(BpShaped);
        void *raw = malloc(gb + (size_t)len);
        if (raw) {
            if (n) memcpy(raw, t->shaped, gb);
            memcpy((uint8_t *)raw + gb, s, len);
            free(victim->buf);
            *victim = (BpShapeEntry){
                .hash = key_hash, .last_use = ++t->clock,
                .font_key = f->key, .fb_key = fb_key, .byte_len = len, .glyph_count = n,
                .width_px = w, .buf = raw, .used = true,
            };
            *out_glyphs = n ? (const BpShaped *)victim->buf : t->shaped;
            return n;
        }
    }
    *out_glyphs = t->shaped;
    return n;
}

static uint32_t bp_run_band(const BpTextRun *tr) {
    if (!tr || (tr->align & (BP_RUN_BANDED | BP_RUN_CLIP_INDEX)) != (BP_RUN_BANDED | BP_RUN_CLIP_INDEX)) return 0u;
    uint32_t lane1 = 0;
    float f1 = tr->clip[1];
    memcpy(&lane1, &f1, sizeof(lane1));
    return lane1 & BP_MAX_DRAW_BAND;
}

static float bp_align_offset(uint8_t align, float box_w, float text_w) {
    uint8_t al = align & 0x03u;
    if (al == 1u) return (box_w - text_w) * 0.5f;
    if (al == 2u) return box_w - text_w;
    return 0.0f;
}

typedef struct {
    bp_f16x4 color;
    uint32_t clip_ix;
    BpGlyphInst *out;
    uint32_t n;
    uint32_t cap;
    float shift_x, shift_y, loose;
} BpEmit;

static void bp_emit_glyph(BpText *t, BpEmit *em, BpSizedFont *f, uint32_t gid, float gx, float base_px, float dy) {
    if (em->n >= em->cap || !isfinite(gx) || !isfinite(base_px) || !isfinite(dy)) return;
    bool single_bin = (f->key & 0xFFFFu) > BP_SINGLE_BIN_PX * 4u;
    float fl = single_bin ? roundf(gx) : floorf(gx);
    uint32_t subbin = single_bin ? 0u : ((uint32_t)floorf((gx - fl) * 4.0f) & 3u);
    const BpGlyphEntry *e = bp_raster(t, f, gid, subbin);
    if (!e || e->w == 0 || e->h == 0) return;
    float inv = 1.0f / (float)BP_ATLAS_DIM;
    float snap_y = roundf(base_px - dy);
    BpGlyphInst *g = &em->out[em->n++];
    g->pos = (bp_f32x2){ fl + (float)e->bx, snap_y - (float)e->by };
    if (em->shift_x != 0.0f || em->shift_y != 0.0f || em->loose != 0.0f) {
        g->pos = (bp_f32x2){
            g->pos[0] + em->shift_x + em->loose * (gx - fl - 0.25f * (float)subbin),
            g->pos[1] + em->shift_y + em->loose * (base_px - dy - snap_y),
        };
    }
    g->color = em->color;
    g->size = (bp_f16x2){ (_Float16)e->w, (_Float16)e->h };
    g->uv_pos = (bp_f16x2){ (_Float16)((float)e->x * inv), (_Float16)((float)e->y * inv) };
    g->uv_size = (bp_f16x2){ (_Float16)((float)e->w * inv), (_Float16)((float)e->h * inv) };
    g->clip_ix = em->clip_ix;
}

static void bp_emit_range(BpText *t, BpEmit *em, BpSizedFont *f, BpSizedFont *fb,
                          const BpShaped *shaped, uint32_t i0, uint32_t i1, float x_px, float base_px) {
    float pen = x_px;
    for (uint32_t i = i0; i < i1; i++) {
        const BpShaped *g = &shaped[i];
        if (!g->blank) bp_emit_glyph(t, em, g->fb ? fb : f, g->gid, pen + g->dx, base_px, g->dy);
        pen += g->adv;
    }
}

static void bp_emit_line(BpText *t, BpEmit *em, BpSizedFont *f, BpSizedFont *fb,
                         const uint8_t *s, uint32_t len, const BpTextRun *tr) {
    float sc = t->scale;
    float box_x = tr->rect[0] * sc, box_w = tr->rect[2] * sc;
    float tw = 0.0f;
    const BpShaped *shaped = NULL;
    uint32_t n = bp_shape(t, f, fb, s, len, &tw, &shaped);
    uint32_t keep = n, ell = 0;
    if (tw > (tr->rect[2] + 1.0f) * sc && tr->rect[2] > 20.0f) {
        float ell_adv = 0.0f;
        ell = FT_Get_Char_Index(f->ft, 0x2026u);
        if (ell && FT_Load_Glyph(f->ft, ell, FT_LOAD_DEFAULT | FT_LOAD_TARGET_LIGHT) == 0) {
            ell_adv = (float)f->ft->glyph->advance.x / 64.0f;
        }
        float w = 0.0f;
        keep = 0;
        while (keep < n && w + shaped[keep].adv <= box_w - ell_adv) w += shaped[keep++].adv;
        tw = w + ell_adv;
    }
    float ox = box_x + bp_align_offset(tr->align, box_w, tw);
    bool trim_cap = (tr->align & BP_RUN_TRIM_CAP) != 0u;
    float base;
    if (trim_cap && f->cap_px > 0.0f) {
        base = tr->rect[1] * sc + (tr->rect[3] * sc + f->cap_px) * 0.5f;
    } else {
        base = tr->rect[1] * sc + (tr->rect[3] * sc + f->ascent_px - f->descent_px) * 0.5f;
    }
    bp_emit_range(t, em, f, fb, shaped, 0, keep, ox, base);
    if (keep < n && ell) {
        float pen = ox;
        for (uint32_t i = 0; i < keep; i++) pen += shaped[i].adv;
        bp_emit_glyph(t, em, f, ell, pen, base, 0.0f);
    }
}

static uint32_t bp_emit_wrapped(BpText *t, BpEmit *em, BpSizedFont *f, BpSizedFont *fb,
                                const uint8_t *s, uint32_t len, const BpTextRun *tr) {
    float sc = t->scale;
    float box_x = tr->rect[0] * sc, box_w = tr->rect[2] * sc;
    float bottom = (tr->rect[1] + tr->rect[3]) * sc;
    float pitch = f->line_px;
    float base = tr->rect[1] * sc + pitch - f->descent_px;
    uint32_t line_idx = 0, p0 = 0;
    while (p0 <= len) {
        if (em && em->n >= em->cap) return line_idx;
        uint32_t p1 = p0;
        while (p1 < len && s[p1] != '\n' && s[p1] != '\r') p1++;
        float pw = 0.0f;
        const BpShaped *shaped = NULL;
        uint32_t n = p1 > p0 ? bp_shape(t, f, fb, s + p0, p1 - p0, &pw, &shaped) : 0u;
        uint32_t start = 0;
        do {
            if (base + f->descent_px > bottom + 0.5f) return line_idx;
            float w = 0.0f;
            uint32_t i = start, brk = UINT32_MAX;
            while (i < n) {
                float a = shaped[i].adv;
                bool space = s[p0 + shaped[i].cluster] == ' ';
                if (w + a > box_w && i > start) { if (space && brk != i - 1u) brk = i; break; }
                if (space) brk = i;
                w += a; i++;
            }
            uint32_t end = i, next = i;
            if (i < n && brk != UINT32_MAX && brk > start) { end = brk; next = brk + 1; }
            if (em) {
                float lw = 0.0f;
                for (uint32_t k = start; k < end; k++) lw += shaped[k].adv;
                bp_emit_range(t, em, f, fb, shaped, start, end, box_x + bp_align_offset(tr->align, box_w, lw), base);
            }
            base += pitch;
            line_idx++;
            start = next;
        } while (start < n);
        if (p1 >= len) break;
        p0 = p1 + ((s[p1] == '\r' && p1 + 1u < len && s[p1 + 1u] == '\n') ? 2u : 1u);
    }
    return line_idx;
}

uint32_t bp_text_shape_band(
    BpText *t,
    const BpTextRun *runs, uint32_t run_count,
    const uint8_t *text_bytes, uint64_t text_len,
    bool overlay,
    BpGlyphInst *out, uint32_t start, uint32_t cap,
    BpClipRect *clips, uint32_t *clip_count, uint32_t clip_cap, uint32_t frame_clips,
    int32_t want_band
) {
    if (!t || !runs || !text_bytes || !out || want_band > (int32_t)BP_MAX_DRAW_BAND) return 0;
    BpEmit em = { .out = out, .n = start, .cap = cap };
    for (uint32_t i = 0; i < run_count; i++) {
        const BpTextRun *tr = &runs[i];
        if (((tr->align & BP_RUN_OVERLAY) != 0) != overlay) continue;
        if (want_band >= 0 && bp_run_band(tr) != (uint32_t)want_band) continue;
        if (tr->size_milli == 0u || tr->byte_len == 0 || (uint64_t)tr->byte_off + tr->byte_len > text_len) continue;
        if (!(tr->rect[2] > 1.0f) || !(tr->rect[3] > 1.0f) || tr->rgba[3] == 0) continue;

        float sx = isfinite(tr->shift[0]) ? tr->shift[0] : 0.0f;
        float sy = isfinite(tr->shift[1]) ? tr->shift[1] : 0.0f;
        em.shift_x = sx * t->scale;
        em.shift_y = sy * t->scale;
        em.loose = isfinite(tr->loose) ? fminf(fmaxf(tr->loose, 0.0f), 1.0f) : 0.0f;

        float cx = tr->rect[0] + sx, cy = tr->rect[1] + sy, cw = tr->rect[2], ch = tr->rect[3];
        BpClipRect want_clip = { { cx, cy, cw, ch }, { 0, 0, 0, 0 } };
        if ((tr->align & BP_RUN_CLIP_INDEX) != 0u) {
            uint32_t ref_ix = 0;
            float f0 = tr->clip[0];
            memcpy(&ref_ix, &f0, sizeof(ref_ix));
            if (ref_ix != BP_NO_CLIP && clips && ref_ix < frame_clips && ref_ix < clip_cap) {
                const BpClipRect *rc = &clips[ref_ix];
                if (rc->rect[2] > 0.0f && rc->rect[3] > 0.0f) {
                    float x0 = fmaxf(cx, rc->rect[0]), y0 = fmaxf(cy, rc->rect[1]);
                    float x1 = fminf(cx + cw, rc->rect[0] + rc->rect[2]), y1 = fminf(cy + ch, rc->rect[1] + rc->rect[3]);
                    want_clip.rect = (bp_f32x4){ x0, y0, fmaxf(0.0f, x1 - x0), fmaxf(0.0f, y1 - y0) };
                    want_clip.radii = rc->radii;
                }
            }
        } else if (tr->clip[2] > 0.0f && tr->clip[3] > 0.0f) {
            float x0 = fmaxf(cx, tr->clip[0]), y0 = fmaxf(cy, tr->clip[1]);
            float x1 = fminf(cx + cw, tr->clip[0] + tr->clip[2]), y1 = fminf(cy + ch, tr->clip[1] + tr->clip[3]);
            want_clip.rect = (bp_f32x4){ x0, y0, fmaxf(0.0f, x1 - x0), fmaxf(0.0f, y1 - y0) };
        }
        if (!(want_clip.rect[2] > 0.5f) || !(want_clip.rect[3] > 0.5f)) continue;
        if (!clips || !clip_count || *clip_count >= clip_cap) continue;

        BpSizedFont *fb = bp_get_font(t, BP_FALLBACK_SLOT, tr->size_milli);
        BpSizedFont *f = bp_get_font(t, tr->face, tr->size_milli);
        if (!f) continue;
        if (fb && !fb->used) fb = bp_get_font(t, BP_FALLBACK_SLOT, tr->size_milli);
        if (fb == f) fb = NULL;

        uint32_t slot = *clip_count;
        uint32_t pol = (tr->align & BP_RUN_ON_LIGHT) ? 1u : ((tr->align & BP_RUN_ON_DARK) ? 2u : 0u);
        em.clip_ix = slot | (pol << 30);
        float a = (float)tr->rgba[3] / 255.0f;
        em.color = (bp_f16x4){
            (_Float16)(bp_srgb_to_lin_u8(tr->rgba[0]) * a),
            (_Float16)(bp_srgb_to_lin_u8(tr->rgba[1]) * a),
            (_Float16)(bp_srgb_to_lin_u8(tr->rgba[2]) * a),
            (_Float16)a,
        };
        const uint8_t *s = text_bytes + tr->byte_off;
        float size_pt = (float)tr->size_milli / 64.0f;
        bool wrapped = ((tr->align & BP_RUN_TRIM_CAP) == 0u) && tr->rect[3] > size_pt * 2.2f;
        uint32_t g_start = em.n;
        if (wrapped) bp_emit_wrapped(t, &em, f, fb, s, tr->byte_len, tr);
        else bp_emit_line(t, &em, f, fb, s, tr->byte_len, tr);
        if (em.n > g_start) {
            clips[slot] = want_clip;
            (*clip_count)++;
        }
    }
    return em.n - start;
}

bool bp_text_take_dirty(BpText *t, uint32_t *y0, uint32_t *y1) {
    if (!t || t->dirty_y1 <= t->dirty_y0) return false;
    *y0 = t->dirty_y0;
    *y1 = t->dirty_y1 > BP_ATLAS_DIM ? BP_ATLAS_DIM : t->dirty_y1;
    t->dirty_y0 = BP_ATLAS_DIM;
    t->dirty_y1 = 0;
    return true;
}

const uint8_t *bp_text_atlas(const BpText *t) {
    return t ? t->atlas : NULL;
}

static uint16_t bp_size_milli(float size_pt) {
    if (!(size_pt > 0.0f) || !isfinite(size_pt)) return 0u;
    if (size_pt >= 1023.984375f) return 65535u;
    long long sm = llround((double)size_pt * 64.0);
    return (uint16_t)(sm < 1 ? 1 : sm);
}

bool bp_text_font_metrics(BpText *t, float size_pt, uint32_t face, float out[4]) {
    if (!t || !out) return false;
    uint16_t sm = bp_size_milli(size_pt);
    if (!sm) return false;
    BpSizedFont *f = bp_get_font(t, face < BP_FACE_SLOTS ? face : 0u, sm);
    if (!f) return false;
    float sc = (isfinite(t->scale) && t->scale > 0.0f) ? t->scale : 1.0f;
    out[0] = f->ascent_px / sc;
    out[1] = fmaxf(f->descent_px / sc, 0.0f);
    float line = fmaxf(f->line_px / sc, out[0] + out[1]);
    out[2] = fmaxf(line - out[0] - out[1], 0.0f);
    out[3] = fmaxf(f->cap_px / sc, 0.0f);
    return true;
}

float bp_text_measure(BpText *t, float scale, const uint8_t *text, uint64_t text_len,
                      float size_pt, uint32_t weight, const uint8_t *family, uint64_t family_len,
                      float max_width_pt, float *out_height_pt, float *out_baseline_pt) {
    if (!t) return 0.0f;
    (void)family; (void)family_len;
    float sc = (isfinite(scale) && scale >= 0.25f) ? scale : t->scale;
    uint16_t sm = bp_size_milli(size_pt);
    if (!sm) return 0.0f;
    uint32_t slot = weight > 3u ? (weight == 4u ? BP_FACE_MONO : 0u) : weight;
    BpSizedFont *fb = bp_get_font(t, BP_FALLBACK_SLOT, sm);
    BpSizedFont *f = bp_get_font(t, slot, sm);
    if (!f) return 0.0f;
    if (fb == f) fb = NULL;

    float line_pt = f->line_px / t->scale;
    float asc_pt = f->ascent_px / t->scale;
    if (out_height_pt) *out_height_pt = line_pt;
    if (out_baseline_pt) *out_baseline_pt = asc_pt;
    if (!text || text_len == 0) return 0.0f;

    uint32_t len = text_len > 0x7FFFFFFFu ? 0x7FFFFFFFu : (uint32_t)text_len;
    if (max_width_pt <= 0.0f) {
        float w_px = 0.0f;
        const BpShaped *shaped = NULL;
        bp_shape(t, f, fb, text, len, &w_px, &shaped);
        (void)sc;
        return w_px / t->scale;
    }

    float max_px = max_width_pt * t->scale;
    float widest_px = 0.0f;
    uint32_t lines = 0, p0 = 0;
    while (p0 <= len) {
        uint32_t p1 = p0;
        while (p1 < len && text[p1] != '\n' && text[p1] != '\r') p1++;
        float pw = 0.0f;
        const BpShaped *shaped = NULL;
        uint32_t n = p1 > p0 ? bp_shape(t, f, fb, text + p0, p1 - p0, &pw, &shaped) : 0u;
        uint32_t start = 0;
        do {
            float w = 0.0f;
            uint32_t i = start, brk = UINT32_MAX;
            while (i < n) {
                float a = shaped[i].adv;
                bool space = text[p0 + shaped[i].cluster] == ' ';
                if (w + a > max_px && i > start) { if (space && brk != i - 1u) brk = i; break; }
                if (space) brk = i;
                w += a; i++;
            }
            uint32_t end = i, next = i;
            if (i < n && brk != UINT32_MAX && brk > start) { end = brk; next = brk + 1; }
            float lw = 0.0f;
            for (uint32_t k = start; k < end; k++) lw += shaped[k].adv;
            if (lw > widest_px) widest_px = lw;
            lines++;
            start = next;
        } while (start < n);
        if (p1 >= len) break;
        p0 = p1 + ((text[p1] == '\r' && p1 + 1u < len && text[p1 + 1u] == '\n') ? 2u : 1u);
    }
    if (out_height_pt) *out_height_pt = line_pt * (float)(lines ? lines : 1u);
    return widest_px / t->scale;
}

static BpText *g_measure_text = NULL;

float blood_host_measure_text(const uint8_t *text, uint64_t text_len,
                              float size_pt, uint32_t weight, float scale,
                              float max_width_pt, float *out_height_pt, float *out_baseline_pt) {
    if (!g_measure_text) {
        g_measure_text = bp_text_create(scale > 0.25f ? scale : 1.0f);
    }
    if (!g_measure_text) return 0.0f;
    if (scale >= 0.25f) bp_text_set_scale(g_measure_text, scale);
    return bp_text_measure(g_measure_text, scale, text, text_len, size_pt, weight,
                           NULL, 0, max_width_pt, out_height_pt, out_baseline_pt);
}

uint32_t blood_host_font_metrics(float size_pt, uint32_t face, float out[4]) {
    if (!g_measure_text) g_measure_text = bp_text_create(1.0f);
    if (!g_measure_text || !bp_text_font_metrics(g_measure_text, size_pt, face, out)) return 0u;
    return 4u;
}
