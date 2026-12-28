#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(location = 0) out vec2 v_pt;
layout(location = 1) flat out uint v_iid;

void main() {
    uint vid = uint(gl_VertexIndex);
    uint iid = uint(gl_InstanceIndex);
    QuadInst q = quads[iid];
    vec4 sh = f16x4(q.shadow);
    float pad = (q.kind == 0u && sh.x > 0.01 && sh.w > 0.001) ? (sh.x * 2.4 + abs(sh.y) + 2.0) : 1.5;
    vec2 lo = q.rect.xy - vec2(pad);
    vec2 hi = q.rect.xy + q.rect.zw + vec2(pad);
    vec2 corners[6] = vec2[6](
        vec2(lo.x, lo.y), vec2(hi.x, lo.y), vec2(lo.x, hi.y),
        vec2(hi.x, lo.y), vec2(hi.x, hi.y), vec2(lo.x, hi.y)
    );
    v_pt = corners[vid];
    gl_Position = to_ndc(v_pt);
    v_iid = iid;
}
