#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(location = 0) out vec2 v_pt;
layout(location = 1) out vec4 v_color;
layout(location = 2) flat out uint v_clip_ix;

void main() {
    uint vid = uint(gl_VertexIndex);
    uint iid = uint(gl_InstanceIndex);
    TriInst t = triangles[iid];
    vec2 pts[3] = vec2[3](t.a, t.b, t.c);
    uvec2 cols[3] = uvec2[3](t.ink_a, t.ink_b, t.ink_c);
    v_pt = pts[vid];
    gl_Position = to_ndc(v_pt);
    v_color = f16x4(cols[vid]);
    v_clip_ix = t.info.x;
}
