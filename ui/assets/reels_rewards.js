(function (root) {
  'use strict';

  // An English label in the viewer's language (window.ECHO_I18N from web/src/i18n); its key is
  // 'vrc.' + its words, as in vr_ui_canvas.js. {name} takes vars.name. No app: the English.
  function lbl(text, vars) {
    if (typeof text !== 'string' || !text) return text;
    const key = 'vrc.' + text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const api = typeof window !== 'undefined' && window.ECHO_I18N && typeof window.ECHO_I18N.t === 'function' ? window.ECHO_I18N : null;
    let out = text;
    if (api) {
      try {
        const got = api.t(key, text, vars);
        if (typeof got === 'string' && got) out = got;
      } catch (e) { /* keep the English */ }
    }
    if (vars) out = out.replace(/\{(\w+)\}/g, (whole, name) => (vars[name] === undefined ? whole : String(vars[name])));
    return out;
  }

  function thresholdMs(mediaType, durationMs) {
    // The app sets ECHO_REEL_REWARDS from /api/config (features.reel_rewards). While rewards are
    // off no watch earns one, so the player sends no claim (it would answer 503 REWARDS_DISABLED).
    if (root.ECHO_REEL_REWARDS === false) return null;
    if (String(mediaType || '').toLowerCase() === 'image') return 3000;
    const duration = Number(durationMs);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    return Math.min(10000, Math.max(3000, Math.round(duration * 0.5)));
  }

  function progressMessage(result) {
    const payload = result || {};
    if (payload.credit_awarded) {
      const earned = Number(payload.credits_earned_today || 0);
      const amount = Math.max(1, Number(payload.credits_awarded_amount || 1));
      if (payload.jackpot) return lbl('JACKPOT! +{amount} ECHO CREDITS · {n}/5 TODAY', { amount, n: earned });
      return lbl('+1 ECHO CREDIT · {n}/5 EARNED TODAY', { n: earned });
    }
    if (payload.daily_cap_reached) return lbl('DAILY REEL CREDIT CAP REACHED');
    const progress = Math.max(0, Number(payload.progress || 0));
    const target = Math.max(1, Number(payload.target || 10));
    return lbl('{progress}/{target} ELIGIBLE REELS · {left} TO NEXT CREDIT', { progress, target, left: Math.max(0, target - progress) });
  }

  const api = { thresholdMs, progressMessage };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ReelsRewards = api;
})(typeof window !== 'undefined' ? window : globalThis);
