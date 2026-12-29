#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(location = 0) out vec2 v_pt;
layout(location = 1) out vec2 v_uv;
layout(location = 2) flat out uint v_iid;

void main() {
    uint vid = uint(gl_VertexIndex);
    uint iid = uint(gl_InstanceIndex);
    ImageInst m = images[iid];
    vec2 o = unit_quad(vid);
    v_pt = m.rect.xy + o * m.rect.zw;
    gl_Position = to_ndc(v_pt);
    v_uv = mix(m.uv.xy, m.uv.zw, o);
    v_iid = iid;
}
