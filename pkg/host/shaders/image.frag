#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(set = 1, binding = 0) uniform sampler2D image_tex;

layout(location = 0) in vec2 v_pt;
layout(location = 1) in vec2 v_uv;
layout(location = 2) flat in uint v_iid;
layout(location = 0) out vec4 out_color;

const uint IMAGE_FLAG_PREMUL_SRGB = 0x40u;
const uint IMAGE_FLAG_OPAQUE_XRGB = 0x80u;

vec3 decode_srgb3(vec3 c) {
    return vec3(bp_srgb_decode(c.r), bp_srgb_decode(c.g), bp_srgb_decode(c.b));
}

void main() {
    ImageInst m = images[v_iid];
    float clip_cov = 1.0;
    vec2 pt = frag_pt(gl_FragCoord.xy);
    if ((m.flags & 32u) != 0u) {
        uint cslot = m.flags >> 16u;
        if (cslot >= uint(clips.length())) { discard; }
        clip_cov = clip_coverage(clips[cslot], pt, 0.5 / max(u.scale, 1.0));
        if (clip_cov <= 0.0005) { discard; }
    } else if (clipped(m.clip, pt)) {
        discard;
    }

    vec4 c = textureLod(image_tex, v_uv, 0.0);
    vec4 premul_lin;
    if ((m.flags & IMAGE_FLAG_OPAQUE_XRGB) != 0u) {
        // Opaque XRGB DMA-BUF / SHM sampled as UNORM: decode sRGB -> linear, force alpha = 1.
        premul_lin = vec4(decode_srgb3(clamp(c.rgb, vec3(0.0), vec3(1.0))), 1.0);
    } else if ((m.flags & IMAGE_FLAG_PREMUL_SRGB) != 0u) {
        // Premultiplied sRGB BGRA/RGBA DMA-BUF sampled as UNORM:
        // safely unpremultiply in sRGB, decode sRGB -> linear, then re-premultiply in linear space.
        float a = clamp(c.a, 0.0, 1.0);
        vec3 straight_srgb = clamp(c.rgb / max(a, 1e-5), vec3(0.0), vec3(1.0));
        vec3 straight_lin = decode_srgb3(straight_srgb);
        premul_lin = vec4(straight_lin * a, a);
    } else {
        // Standard Blood UI image: straight-alpha sRGB texture sampled through SRGB view (returns linear).
        premul_lin = vec4(c.rgb * c.a, c.a);
    }

    vec4 oc = premul_lin * f16x4(m.tint) * clip_cov;
    if (oc.a <= 0.0005) { discard; }
    out_color = oc;
}
