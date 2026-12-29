#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(location = 0) in vec2 v_pt;
layout(location = 1) flat in uint v_iid;
layout(location = 0) out vec4 out_color;

void main() {
    QuadInst q = quads[v_iid];
    vec4 fill = f16x4(q.fill);
    float aa = 0.5 / max(u.scale, 1.0);
    vec2 pt = frag_pt(gl_FragCoord.xy);
    float clip_cov = 1.0;
    if ((q.flags & 32u) != 0u) {
        uint cslot = q.flags >> 16u;
        if (cslot >= uint(clips.length())) { discard; }
        clip_cov = clip_coverage(clips[cslot], pt, aa);
        if (clip_cov <= 0.0005) { discard; }
    } else if (clipped(q.clip, pt)) {
        discard;
    }
    vec2 half_sz = q.rect.zw * 0.5;
    vec2 p = pt - (q.rect.xy + half_sz);
    vec4 r4 = f16x4(q.radii);
    float rad = quad_corner_radius(p, r4);
    float max_rad = max(max(r4.x, r4.y), max(r4.z, r4.w));
    float d = sdf_rrect(p, half_sz, rad, (q.flags & 1u) != 0u);
    float fill_cov = clamp(0.5 - d / (2.0 * aa), 0.0, 1.0);
    if (max_rad <= 0.01) {
        fill_cov = sharp_fill_cov(q.rect, pt);
    }
    if (q.kind == 1u) {
        float vc = fill_cov * clip_cov;
        if (vc <= 0.0005) { discard; }
        out_color = fill * vc;
        return;
    }
    if (q.kind == 4u) {
        vec2 ur = p / max(half_sz, vec2(1e-4));
        float d2 = dot(ur, ur);
        if (d2 >= 1.0) { discard; }
        float s0 = f16x4(q.shadow).x;
        float sigma = (s0 > 0.01) ? s0 : 0.45;
        float k = 0.5 / (sigma * sigma);
        float edge = exp(-k);
        float fall = clamp((exp(-k * d2) - edge) / max(1.0 - edge, 1e-5), 0.0, 1.0) * (1.0 - d2);
        vec4 oc = fill * (fall * clip_cov);
        if (oc.a <= 0.0005) { discard; }
        out_color = vec4(ign_dither_srgb(gl_FragCoord.xy, oc), oc.a);
        return;
    }
    if (q.kind == 2u || q.kind == 3u) {
        if (fill_cov <= 0.0005) { discard; }
        vec4 rim = f16x4(q.border);
        vec4 lit = f16x4(q.shadow);
        vec4 rim_ink = f16x4(q.second_ink);
        bool pill = (q.kind == 3u);
        vec2 k = min(vec2(max(max_rad * 1.25, 12.0)), max(half_sz * 0.85, vec2(2.0)));
        vec2 d_pos = max(half_sz - p, vec2(0.0));
        vec2 d_neg = max(half_sz + p, vec2(0.0));
        vec2 raw_n = exp(-d_pos / k) - exp(-d_neg / k);
        vec2 n = raw_n / sqrt(dot(raw_n, raw_n) + 0.015);
        float top_light = clamp(-n.y, 0.0, 1.0);
        float bot_bounce = clamp(n.y, 0.0, 1.0);
        float diag_tl = pow(clamp(dot(n, normalize(vec2(-0.65, -0.76))), 0.0, 1.0), 2.1);
        float diag_br = pow(clamp(dot(n, normalize(vec2(0.65, 0.76))), 0.0, 1.0), 2.4);
        vec3 hi = vec3(1.0);
        if (rim_ink.w > 0.0005) {
            vec3 unpre = clamp(rim_ink.rgb / max(rim_ink.w, 0.0005), vec3(0.0), vec3(1.0));
            hi = unpre / max(max(unpre.r, unpre.g), max(unpre.b, 0.001));
        }
        vec4 col = fill * fill_cov;
        if (lit.z > 0.0005) {
            float wash_span = min(max(q.rect.w, 1.0) / 5.2, 6.0);
            float sheen = exp(-max(pt.y - q.rect.y, 0.0) / wash_span) * lit.z * fill_cov;
            col = vec4(col.rgb + hi * sheen, clamp(col.a + sheen * 0.4, 0.0, 1.0));
        }
        if (rim.z > 0.0005) {
            float fresnel = exp(-max(-d, 0.0) / (max(rim.y, 1.0) * 0.36)) * fill_cov;
            float dir_w = pill
                ? (0.45 + 0.65 * top_light)
                : (0.72 + 0.28 * top_light + 0.14 * bot_bounce + lit.y * (0.25 * diag_tl + 0.18 * diag_br));
            float g = fresnel * rim.z * dir_w;
            vec4 gc = vec4(hi * g, clamp(g * 0.82, 0.0, 0.88));
            col = gc + col * (1.0 - gc.a);
        }
        float ring = clamp(fill_cov - clamp(0.5 - (d + max(rim.x, 0.5)) / (2.0 * aa), 0.0, 1.0), 0.0, 1.0);
        if (ring > 0.0005 && rim_ink.w > 0.0005) {
            float rim_w = pill
                ? (0.30 + 0.85 * top_light)
                : (0.45 + 0.55 * top_light + 0.25 * bot_bounce + lit.x * (0.35 * diag_tl + 0.22 * diag_br));
            vec4 bc = rim_ink * (ring * rim_w);
            if ((q.flags & 16u) == 0u && rim.w > 0.0005) {
                float prism = rim.w * ring * (0.35 + 0.65 * (diag_tl + diag_br));
                vec3 disp = vec3(clamp(-n.x, 0.0, 1.0), clamp(abs(n.y), 0.0, 1.0) * 0.5, clamp(n.x, 0.0, 1.0));
                bc = vec4(bc.rgb + disp * (prism * 0.35), bc.a);
            }
            col = bc + col * (1.0 - clamp(bc.a, 0.0, 1.0));
        }
        col = col * clip_cov;
        if (col.a <= 0.0005) { discard; }
        out_color = vec4(ign_dither_srgb(gl_FragCoord.xy, col), col.a);
        return;
    }
    if (q.kind == 5u) {
        if (fill_cov <= 0.0005) { discard; }
        vec4 gsh = f16x4(q.shadow);
        vec4 gb = f16x4(q.border);
        float tx = clamp((pt.x - q.rect.x) / max(q.rect.z, 1.0), 0.0, 1.0);
        float ty = clamp((pt.y - q.rect.y) / max(q.rect.w, 1.0), 0.0, 1.0);
        float t = (gsh.x > 0.5) ? ty : tx;
        vec4 grad = mix(fill, f16x4(q.second_ink), t);
        float ra = 0.0;
        if (gb.x > 0.01 && gsh.y > 0.001) {
            float ring = clamp(fill_cov - clamp(0.5 - (d + gb.x) / (2.0 * aa), 0.0, 1.0), 0.0, 1.0);
            ra = clamp(gsh.y * ring, 0.0, 1.0);
        }
        vec4 gcol = (vec4(ra) + grad * max(fill_cov - ra, 0.0)) * clip_cov;
        if (gcol.a <= 0.0005) { discard; }
        out_color = vec4(ign_dither_srgb(gl_FragCoord.xy, gcol), gcol.a);
        return;
    }
    vec4 oc = vec4(0.0);
    vec4 shadow = f16x4(q.shadow);
    bool has_shadow = shadow.x > 0.01 && shadow.w > 0.001 && fill_cov < 1.0;
    if (has_shadow) {
        vec2 sp = p - vec2(0.0, shadow.y);
        oc = vec4(0.0, 0.0, 0.0, shadow_rounded_box(sp, half_sz, shadow_corner_radius(sp, r4, shadow.x), shadow.x, max_rad <= 0.01) * shadow.w);
    }
    vec4 bc = vec4(0.0);
    float bw = f16x4(q.border).x;
    vec4 ink = f16x4(q.second_ink);
    if (bw > 0.01 && ink.w > 0.001) {
        float inner_cov = clamp(0.5 - (d + bw) / (2.0 * aa), 0.0, 1.0);
        bc = ink * clamp(fill_cov - inner_cov, 0.0, 1.0);
    }
    vec4 quad_col = bc + fill * max(fill_cov - bc.a, 0.0);
    oc = quad_col + oc * (1.0 - fill_cov);
    oc = oc * clip_cov;
    if (oc.a <= 0.0005) { discard; }
    if (has_shadow) {
        oc = vec4(ign_dither_srgb(gl_FragCoord.xy, oc), oc.a);
    }
    out_color = oc;
}
