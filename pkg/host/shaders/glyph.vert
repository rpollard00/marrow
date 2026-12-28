#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(location = 0) out vec2 v_uv;
layout(location = 1) out vec2 v_pt;
layout(location = 2) flat out vec4 v_color;
layout(location = 3) flat out uint v_clip_ix;
layout(location = 4) out vec2 v_cell;
layout(location = 5) flat out vec2 v_frac;
layout(location = 6) flat out vec2 v_size;

void main() {
    uint vid = uint(gl_VertexIndex);
    uint iid = uint(gl_InstanceIndex);
    GlyphInst g = glyphs[iid];
    vec2 o = unit_quad(vid);
    vec2 px0 = floor(g.pos);
    vec2 frac = g.pos - px0;
    vec2 grow = ceil(frac);
    vec2 sz = unpackHalf2x16(g.size);
    vec2 uvs = unpackHalf2x16(g.uv_size);
    v_cell = o * sz + o * grow;
    v_pt = (px0 + v_cell) / max(u.scale, 1e-4);
    gl_Position = to_ndc(v_pt);
    v_uv = unpackHalf2x16(g.uv_pos) + o * uvs + o * grow * (uvs / max(sz, vec2(1.0)));
    v_color = f16x4(g.color);
    v_clip_ix = g.clip_ix;
    v_frac = frac;
    v_size = sz;
}
