#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(location = 0) in vec2 v_uv;
layout(location = 1) in vec2 v_pt;
layout(location = 2) flat in vec4 v_color;
layout(location = 3) flat in uint v_clip_ix;
layout(location = 4) in vec2 v_cell;
layout(location = 5) flat in vec2 v_frac;
layout(location = 6) flat in vec2 v_size;
layout(location = 0) out vec4 out_color;

float txb_srgb_cov(float a, float ink_lin, float ink_srgb, float bg_srgb) {
    float bg_lin = bp_srgb_decode(bg_srgb);
    float denom = ink_lin - bg_lin;
    if (abs(denom) < 0.02) { return a; }
    float target_lin = bp_srgb_decode(mix(bg_srgb, ink_srgb, a));
    return clamp((target_lin - bg_lin) / denom, 0.0, 1.0);
}

float txb_text_coverage(float cov, float luminance, uint pol) {
    float a = clamp(cov, 0.0, 1.0);
    float ink_lin = clamp(luminance, 0.0, 1.0);
    float ink_srgb = bp_srgb_encode(ink_lin);
    if (pol == 1u) { return txb_srgb_cov(a, ink_lin, ink_srgb, 0.94); }
    if (pol == 2u) { return txb_srgb_cov(a, ink_lin, ink_srgb, 0.06); }
    float t = smoothstep(0.35, 0.65, ink_srgb);
    return mix(txb_srgb_cov(a, ink_lin, ink_srgb, 0.94), txb_srgb_cov(a, ink_lin, ink_srgb, 0.06), t);
}

void main() {
    float coverage_scale = 1.0;
    uint pol = v_clip_ix >> 30u;
    uint slot = v_clip_ix & 0xFFFFu;
    if (slot < uint(clips.length())) {
        vec2 pt = frag_pt(gl_FragCoord.xy);
        ClipRect cr = clips[slot];
        float cc = clip_coverage(cr, pt, 0.5 / max(u.scale, 1.0));
        if (cc <= 0.0005) { discard; }
        coverage_scale = cc;
        vec4 box = cr.rect;
        uint feather = (v_clip_ix >> 16u) & 0x3FFFu;
        if (feather != 0u) {
            float edge = min(pt.y - box.y, box.y + box.w - pt.y);
            coverage_scale = coverage_scale * clamp(edge * (64.0 / float(feather)), 0.0, 1.0);
        }
    }
    float cov = textureLod(atlas, v_uv, 0.0).r;
    if (v_frac.x > 0.0 || v_frac.y > 0.0) {
        vec2 texel = 1.0 / vec2(textureSize(atlas, 0));
        vec2 here = step(v_cell, v_size);
        vec2 back = step(vec2(1.0), v_cell);
        float c00 = cov * here.x * here.y;
        float c10 = textureLod(atlas, v_uv - vec2(texel.x, 0.0), 0.0).r * back.x * here.y;
        float c01 = textureLod(atlas, v_uv - vec2(0.0, texel.y), 0.0).r * here.x * back.y;
        float c11 = textureLod(atlas, v_uv - texel, 0.0).r * back.x * back.y;
        cov = mix(mix(c00, c10, v_frac.x), mix(c01, c11, v_frac.x), v_frac.y);
    }
    if (cov <= 0.002) { discard; }
    vec4 lin = v_color;
    float alpha = max(lin.a, 1e-6);
    float luminance = clamp(dot(lin.rgb / alpha, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    float boosted = txb_text_coverage(cov, luminance, pol) * coverage_scale;
    if (boosted <= 0.002) { discard; }
    out_color = lin * boosted;
}
