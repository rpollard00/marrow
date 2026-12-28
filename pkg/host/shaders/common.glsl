// Shared GLSL 450 structs, bindings, and math helpers for Bloodpie's 6-pipeline Vulkan renderer.
// Mirrors pkg/ui/linux/shaders.wgsl.inc and pkg/ui/mac/ui_types.h byte for byte.

struct QuadInst {
    vec4 rect;
    vec4 clip;
    uint kind;
    uint flags;
    uvec2 radii;
    uvec2 border;
    uvec2 fill;
    uvec2 second_ink;
    uvec2 shadow;
};

struct TriInst {
    vec2 a;
    vec2 b;
    vec2 c;
    uvec2 ink_a;
    uvec2 ink_b;
    uvec2 ink_c;
    uvec4 info;
};

struct GlyphInst {
    vec2 pos;
    uvec2 color;
    uint size;
    uint uv_pos;
    uint uv_size;
    uint clip_ix;
};

struct StrokeInst {
    vec4 ctrl;
    vec4 end_w;
    uvec2 arc;
    uvec2 ink;
    uvec4 info;
};

struct ImageInst {
    vec4 rect;
    vec4 clip;
    vec4 uv;
    uvec2 tint;
    uint image;
    uint flags;
};

struct ClipRect {
    vec4 rect;
    vec4 radii;
};

layout(set = 0, binding = 0, std140) uniform FrameUniforms {
    vec2 viewport_pt;
    float scale;
    uint frame_ix;
} u;

layout(set = 0, binding = 1, std430) readonly buffer QuadBuf { QuadInst quads[]; };
layout(set = 0, binding = 2, std430) readonly buffer GlyphBuf { GlyphInst glyphs[]; };
layout(set = 0, binding = 3, std430) readonly buffer ClipBuf { ClipRect clips[]; };
layout(set = 0, binding = 4, std430) readonly buffer StrokeBuf { StrokeInst strokes[]; };
layout(set = 0, binding = 5, std430) readonly buffer ImageBuf { ImageInst images[]; };
layout(set = 0, binding = 6) uniform sampler2D atlas;
layout(set = 0, binding = 8, std430) readonly buffer TriBuf { TriInst triangles[]; };
layout(set = 0, binding = 9, std140) uniform TargetPxUniform {
    vec2 target_px;
    vec2 _pad_tp;
} tp;

vec4 f16x4(uvec2 v) {
    return vec4(unpackHalf2x16(v.x), unpackHalf2x16(v.y));
}

// Vulkan clip space is Y-down: (-1, -1) is top-left, (+1, +1) is bottom-right.
vec4 to_ndc(vec2 pt) {
    vec2 vp = max(u.viewport_pt, vec2(1.0));
    return vec4((pt.x / vp.x) * 2.0 - 1.0, (pt.y / vp.y) * 2.0 - 1.0, 0.0, 1.0);
}

// Logical point coordinates from gl_FragCoord.xy (top-left origin in Vulkan).
vec2 frag_pt(vec2 pos) {
    float s = max(u.scale, 1e-4);
    vec2 vp = max(u.viewport_pt, vec2(1.0));
    vec2 px = max(tp.target_px, vec2(1.0));
    return (px.x == vp.x * s && px.y == vp.y * s) ? (pos / s) : ((pos * vp) / px);
}

vec2 unit_quad(uint vid) {
    return vec2(float((0x1Au >> vid) & 1u), float((0x34u >> vid) & 1u));
}

float sharp_fill_cov(vec4 r, vec2 pt) {
    bool inside = pt.x >= r.x && pt.x < r.x + r.z && pt.y >= r.y && pt.y < r.y + r.w;
    return inside ? 1.0 : 0.0;
}

bool clipped(vec4 c, vec2 pt) {
    if (all(equal(c, vec4(0.0)))) { return false; }
    return !(c.z > 0.0) || !(c.w > 0.0) ||
        pt.x < c.x || pt.x >= c.x + c.z || pt.y < c.y || pt.y >= c.y + c.w;
}

float clip_coverage(ClipRect cr, vec2 pt, float aa) {
    vec4 c = cr.rect;
    if (all(equal(c, vec4(0.0)))) { return 1.0; }
    float x0 = c.x;
    float y0 = c.y;
    float x1 = c.x + c.z;
    float y1 = c.y + c.w;
    if (!(c.z > 0.0 && c.w > 0.0 && c.z < 1e9 && c.w < 1e9) ||
        !(pt.x >= x0 && pt.x <= x1 && pt.y >= y0 && pt.y <= y1)) {
        return 0.0;
    }
    float tl = (cr.radii.x > 0.01 && cr.radii.x < 1e9) ? cr.radii.x : 0.0;
    float tr = (cr.radii.y > 0.01 && cr.radii.y < 1e9) ? cr.radii.y : 0.0;
    float br = (cr.radii.z > 0.01 && cr.radii.z < 1e9) ? cr.radii.z : 0.0;
    float bl = (cr.radii.w > 0.01 && cr.radii.w < 1e9) ? cr.radii.w : 0.0;
    float max_r = max(max(tl, tr), max(br, bl));
    if (max_r <= 0.01) { return (pt.x < x1 && pt.y < y1) ? 1.0 : 0.0; }
    vec2 qbox = vec2(max(x0 - pt.x, pt.x - x1), max(y0 - pt.y, pt.y - y1));
    float d = length(max(qbox, vec2(0.0))) + min(max(qbox.x, qbox.y), 0.0);
    if (tl > 0.0 && pt.x < x0 + tl && pt.y < y0 + tl) { d = max(d, length(pt - vec2(x0 + tl, y0 + tl)) - tl); }
    if (tr > 0.0 && pt.x > x1 - tr && pt.y < y0 + tr) { d = max(d, length(pt - vec2(x1 - tr, y0 + tr)) - tr); }
    if (br > 0.0 && pt.x > x1 - br && pt.y > y1 - br) { d = max(d, length(pt - vec2(x1 - br, y1 - br)) - br); }
    if (bl > 0.0 && pt.x < x0 + bl && pt.y > y1 - bl) { d = max(d, length(pt - vec2(x0 + bl, y1 - bl)) - bl); }
    return clamp(0.5 - d / (2.0 * aa), 0.0, 1.0);
}

float poly_erf(float x) {
    float s = sign(x);
    float a = abs(x);
    float t = 1.0 / (1.0 + 0.3275911 * a);
    float y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-a * a);
    return s * y;
}

float shadow_rounded_box(vec2 p, vec2 half_size, float r, float sigma, bool sharp) {
    float s = max(sigma * 0.5, 0.5);
    float inv_s = 1.0 / (1.41421356 * s);
    vec2 qa = abs(p);
    if (sharp) {
        float gx = 0.5 * (poly_erf((half_size.x - qa.x) * inv_s) + poly_erf((half_size.x + qa.x) * inv_s));
        float gy = 0.5 * (poly_erf((half_size.y - qa.y) * inv_s) + poly_erf((half_size.y + qa.y) * inv_s));
        return clamp(gx * gy, 0.0, 1.0);
    }
    float rad = clamp(r, 0.0, min(half_size.x, half_size.y));
    vec2 q = qa - (half_size - vec2(rad));
    vec2 qp = max(q, vec2(0.0));
    float d = length(qp) + min(max(q.x, q.y), 0.0) - rad;
    float base = 0.5 * (1.0 - poly_erf(d * inv_s));
    float delta = 3.0 * s * s / (2.0 * max(rad, 1e-3));
    float arc = 0.6666667 * base + 0.3333333 * (0.5 * (1.0 - poly_erf((d + delta) * inv_s)));
    float corner_w = 0.0;
    if (q.x > 0.0 && q.y > 0.0) {
        corner_w = 1.0;
    } else if (q.y > 0.0) {
        corner_w = clamp(0.5 + q.x * (0.5 / s), 0.0, 1.0);
    } else if (q.x > 0.0) {
        corner_w = clamp(0.5 + q.y * (0.5 / s), 0.0, 1.0);
    }
    return clamp(mix(base, arc, corner_w), 0.0, 1.0);
}

float sdf_rrect(vec2 p, vec2 half_size, float r, bool squircle) {
    float min_half = min(half_size.x, half_size.y);
    float rad = min(r, min_half);
    vec2 q = abs(p) - (half_size - vec2(rad));
    vec2 qp = max(q, vec2(0.0));
    float outer;
    if (squircle && rad > 1.5 && rad < min_half * 0.95 && qp.x > 0.0 && qp.y > 0.0) {
        float ratio = rad / max(min_half, 1e-4);
        float exp_p = mix(2.7, 2.0, smoothstep(0.55, 0.95, ratio));
        vec2 n = qp / rad;
        outer = pow(pow(n.x, exp_p) + pow(n.y, exp_p), 1.0 / exp_p) * rad;
    } else {
        outer = length(qp);
    }
    return outer + min(max(q.x, q.y), 0.0) - rad;
}

float quad_corner_radius(vec2 p, vec4 r) {
    vec2 pair = (p.x > 0.0) ? r.yz : r.xw;
    return max((p.y > 0.0) ? pair.y : pair.x, 0.0);
}

float shadow_corner_radius(vec2 sp, vec4 r, float sigma) {
    float s = max(sigma * 0.5, 0.5);
    float tx = smoothstep(-s, s, sp.x);
    float ty = smoothstep(-s, s, sp.y);
    float top_r = mix(max(r.x, 0.0), max(r.y, 0.0), tx);
    float bot_r = mix(max(r.w, 0.0), max(r.z, 0.0), tx);
    return mix(top_r, bot_r, ty);
}

float ign_dither(vec2 pixel_pos) {
    float n = fract(52.9829189 * fract(dot(pixel_pos, vec2(0.06711056, 0.00583715))));
    return (n - 0.5) / 255.0;
}

vec3 ign_dither_srgb(vec2 pixel_pos, vec4 premul) {
    float d = ign_dither(pixel_pos);
    vec3 unpre = premul.rgb / max(premul.a, 1e-6);
    vec3 slope = clamp(2.27488 * pow(max(unpre, vec3(0.0031308)), vec3(7.0 / 12.0)),
                       vec3(1.0 / 12.92), vec3(1.0));
    return max(premul.rgb + d * slope * premul.a, vec3(0.0));
}

float bp_srgb_encode(float l) {
    return (l <= 0.0031308) ? (l * 12.92) : (1.055 * pow(max(l, 0.0031308), 1.0 / 2.4) - 0.055);
}

float bp_srgb_decode(float c) {
    return (c <= 0.04045) ? (c / 12.92) : pow(max(c + 0.055, 0.09545) / 1.055, 2.4);
}
