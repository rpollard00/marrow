#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(location = 0) out vec2 v_pt;
layout(location = 1) flat out uint v_iid;

void main() {
    uint vid = uint(gl_VertexIndex);
    uint iid = uint(gl_InstanceIndex);
    StrokeInst s = strokes[iid];
    float pad = s.end_w.z + 2.0;
    vec2 lo;
    vec2 hi;
    if (s.info.w == 2u) {
        float r = s.end_w.x + pad;
        lo = s.ctrl.xy - vec2(r);
        hi = s.ctrl.xy + vec2(r);
    } else {
        lo = min(s.ctrl.xy, min(s.ctrl.zw, s.end_w.xy)) - vec2(pad);
        hi = max(s.ctrl.xy, max(s.ctrl.zw, s.end_w.xy)) + vec2(pad);
    }
    vec2 corners[6] = vec2[6](
        vec2(lo.x, lo.y), vec2(hi.x, lo.y), vec2(lo.x, hi.y),
        vec2(hi.x, lo.y), vec2(hi.x, hi.y), vec2(lo.x, hi.y)
    );
    v_pt = corners[vid];
    gl_Position = to_ndc(v_pt);
    v_iid = iid;
}
