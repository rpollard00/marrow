#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(location = 0) in vec2 v_pt;
layout(location = 1) flat in uint v_iid;
layout(location = 0) out vec4 out_color;

void main() {
    QuadInst q = quads[v_iid];
    vec2 pt = frag_pt(gl_FragCoord.xy);
    float aa = 0.5 / max(u.scale, 1.0);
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
    fill_cov = fill_cov * clip_cov;
    if (fill_cov <= 0.0005) { discard; }
    out_color = vec4(0.0, 0.0, 0.0, fill_cov);
}
