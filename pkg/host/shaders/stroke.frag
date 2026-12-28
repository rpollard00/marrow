#version 450
#extension GL_GOOGLE_include_directive : require
#include "common.glsl"

layout(location = 0) in vec2 v_pt;
layout(location = 1) flat in uint v_iid;
layout(location = 0) out vec4 out_color;

vec2 bezier_at(vec2 p0, vec2 p1, vec2 p2, float t) {
    float m = 1.0 - t;
    return m * m * p0 + 2.0 * m * t * p1 + t * t * p2;
}

float bezier_t(vec2 p, vec2 p0, vec2 p1, vec2 p2) {
    float t = 0.5;
    for (int i = 0; i < 5; i++) {
        float m = 1.0 - t;
        vec2 db = 2.0 * m * (p1 - p0) + 2.0 * t * (p2 - p1);
        t = clamp(t - dot(bezier_at(p0, p1, p2, t) - p, db) / (dot(db, db) + 1e-5), 0.0, 1.0);
    }
    return t;
}

float bezier_speed_int(float x, float d2, float eps) {
    float r = sqrt(x * x + d2);
    float lt = 0.0;
    if (d2 > eps) {
        lt = d2 * sign(x) * log(max((abs(x) + r) / sqrt(d2), 1.0));
    }
    return 0.5 * (x * r + lt);
}

float bezier_arc_len(vec2 a, vec2 b, float t) {
    float c2 = dot(a, a);
    float a2 = dot(b, b);
    if (a2 <= 1e-4 * c2) { return t * length(a + (0.5 * t) * b); }
    float sa = sqrt(a2);
    float u0 = dot(a, b) / sa;
    float u1 = u0 + sa * t;
    float d2 = max(c2 - u0 * u0, 0.0);
    float eps = 1e-10 * max(c2, a2);
    return max((bezier_speed_int(u1, d2, eps) - bezier_speed_int(u0, d2, eps)) / sa, 0.0);
}

float bezier_t_for_s(vec2 a, vec2 b, float total, float s_norm) {
    if (s_norm <= 0.0 || s_norm >= 1.0 || total <= 1e-6) { return s_norm; }
    float goal = s_norm * total;
    float lo = 0.0;
    float hi = 1.0;
    float t = s_norm;
    for (int i = 0; i < 6; i++) {
        float err = bezier_arc_len(a, b, t) - goal;
        if (abs(err) <= 1e-5 * total) { return t; }
        if (err < 0.0) { lo = t; } else { hi = t; }
        float spd = length(a + t * b);
        float mid = 0.5 * (lo + hi);
        float cand = (spd > 1e-5) ? (t - err / spd) : mid;
        t = (cand > lo && cand < hi) ? cand : mid;
    }
    return t;
}

float fmod_trunc(float x, float y) {
    return x - y * trunc(x / y);
}

void main() {
    StrokeInst s = strokes[v_iid];
    float hw = s.end_w.z;
    float len = s.end_w.w;
    float aa = 0.75 / max(u.scale, 1.0);
    float clip_cov = 1.0;
    uint cix = s.info.x;
    vec2 pt = frag_pt(gl_FragCoord.xy);
    if (cix != 0xFFFFFFFFu && cix < uint(clips.length())) {
        clip_cov = clip_coverage(clips[cix], pt, 0.5 / max(u.scale, 1.0));
        if (clip_cov <= 0.0005) { discard; }
    }
    vec2 p = pt;
    vec4 arc = f16x4(s.arc);
    float s0 = arc.x;
    float s1 = arc.y;
    float feather = arc.z;
    float period = arc.w;
    bool dashed = (s.info.z & 16u) != 0u && period > 0.01;
    bool is_arc = (s.info.w == 2u);
    float a0 = s.ctrl.z;
    float sweep = s.ctrl.w - a0;
    float d;
    float t;
    if (is_arc) {
        vec2 v = p - s.ctrl.xy;
        d = abs(length(v) - s.end_w.x);
        float ang = a0;
        if (dot(v, v) >= 1e-12) { ang = atan(v.y, v.x); }
        float rel = fmod_trunc(ang - a0, 6.2831853);
        if (sweep >= 0.0) {
            if (rel < 0.0) { rel += 6.2831853; }
        } else if (rel > 0.0) {
            rel -= 6.2831853;
        }
        t = (sweep == 0.0) ? 0.0 : (rel / sweep);
    } else {
        t = bezier_t(p, s.ctrl.xy, s.ctrl.zw, s.end_w.xy);
        d = length(p - bezier_at(s.ctrl.xy, s.ctrl.zw, s.end_w.xy, t));
    }
    bool use_arc_len = false;
    vec2 ba = vec2(0.0);
    vec2 bb = vec2(0.0);
    float bez_total = 0.0;
    float t_raw = t;
    if (!is_arc && (s0 > 0.0 || s1 < 1.0 || feather > 0.01 || dashed)) {
        vec2 p0 = s.ctrl.xy;
        vec2 p1 = s.ctrl.zw;
        vec2 p2 = s.end_w.xy;
        ba = p1 - p0;
        bb = p0 - 2.0 * p1 + p2;
        if (dot(bb, bb) > 1e-4 * dot(ba, ba)) {
            bez_total = bezier_arc_len(ba, bb, 1.0);
            if (bez_total > 1e-6) {
                use_arc_len = true;
                if (t_raw <= 0.0) { t = 0.0; }
                else if (t_raw >= 1.0) { t = 1.0; }
                else { t = clamp(bezier_arc_len(ba, bb, t_raw) / bez_total, 0.0, 1.0); }
            }
        }
    }
    if ((s.info.z & 1u) != 0u) {
        vec2 e0;
        vec2 e1;
        if (is_arc) {
            float r = s.end_w.x;
            e0 = s.ctrl.xy + r * vec2(cos(a0 + sweep * s0), sin(a0 + sweep * s0));
            e1 = s.ctrl.xy + r * vec2(cos(a0 + sweep * s1), sin(a0 + sweep * s1));
        } else {
            float t0 = use_arc_len ? bezier_t_for_s(ba, bb, bez_total, s0) : s0;
            float t1 = use_arc_len ? bezier_t_for_s(ba, bb, bez_total, s1) : s1;
            e0 = bezier_at(s.ctrl.xy, s.ctrl.zw, s.end_w.xy, t0);
            e1 = bezier_at(s.ctrl.xy, s.ctrl.zw, s.end_w.xy, t1);
        }
        float d0 = length(p - e0);
        float d1 = length(p - e1);
        float cap_d = min(d0, d1);
        if (t < s0 || t > s1) {
            if (cap_d > hw + aa) { discard; }
            d = cap_d;
            t = (d0 <= d1) ? s0 : s1;
        } else {
            d = min(d, cap_d);
        }
    } else {
        if (t < s0 || t > s1) { discard; }
        if (!is_arc) {
            vec2 p0 = s.ctrl.xy;
            vec2 p1 = s.ctrl.zw;
            vec2 p2 = s.end_w.xy;
            if (s0 <= 0.0 && t_raw <= 0.0) {
                vec2 tg0 = p1 - p0;
                if (dot(tg0, tg0) < 1e-8) { tg0 = p2 - p0; }
                if (dot(p - p0, tg0) < 0.0) { discard; }
            }
            if (s1 >= 1.0 && t_raw >= 1.0) {
                vec2 tg1 = p2 - p1;
                if (dot(tg1, tg1) < 1e-8) { tg1 = p2 - p0; }
                if (dot(p - p2, tg1) > 0.0) { discard; }
            }
        }
    }
    float cov = clamp((hw + 0.5 * aa - d) / max(aa, 1e-4), 0.0, 1.0) * clip_cov;
    if (cov <= 0.002) { discard; }
    float fade = 1.0;
    if (feather > 0.01) {
        float span = max(len * u.scale, 1e-3);
        fade = clamp((t - s0) * span / feather, 0.0, 1.0);
        fade = fade * fade;
    }
    if (dashed) {
        float duty = float(s.info.y) / 255.0;
        if (fract(t * len / period) > duty) { discard; }
    }
    vec4 ink = f16x4(s.ink);
    float a = ink.a * cov * fade;
    if (a <= 0.0005) { discard; }
    vec4 oc = vec4(ink.rgb * cov * fade, a);
    if (feather > 0.01) {
        oc = vec4(ign_dither_srgb(gl_FragCoord.xy, oc), a);
    }
    out_color = oc;
}
