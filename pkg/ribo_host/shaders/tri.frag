#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(location = 0) in vec2 v_pt;
layout(location = 1) in vec4 v_color;
layout(location = 2) flat in uint v_clip_ix;
layout(location = 0) out vec4 out_color;

void main() {
    uint slot = v_clip_ix & 0xFFFFu;
    float clip_cov = 1.0;
    if (v_clip_ix != 0xFFFFFFFFu && slot < uint(clips.length())) {
        clip_cov = clip_coverage(clips[slot], frag_pt(gl_FragCoord.xy), 0.5 / max(u.scale, 1.0));
        if (clip_cov <= 0.0005) { discard; }
    }
    out_color = v_color * clip_cov;
}
