import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../ui/assets/reels_rewards.js', import.meta.url), 'utf8');

function loadRewards(globals = {}) {
  const window = { ...globals };
  const context = vm.createContext({ window, globalThis: window, Number, String, Math });
  vm.runInContext(source, context, { filename: 'reels_rewards.js' });
  return window.ReelsRewards;
}

test('reward thresholds match image and duration-based video rules', () => {
  const rewards = loadRewards();
  assert.equal(rewards.thresholdMs('image', null), 3000);
  assert.equal(rewards.thresholdMs('video', 4000), 3000);
  assert.equal(rewards.thresholdMs('video', 12000), 6000);
  assert.equal(rewards.thresholdMs('video', 60000), 10000);
  assert.equal(rewards.thresholdMs('video', null), null);
});

test('reward messages expose progress and awarded-credit status', () => {
  const rewards = loadRewards();
  assert.match(rewards.progressMessage({ progress: 7, target: 10 }), /7\/10.*3 TO NEXT CREDIT/);
  assert.match(rewards.progressMessage({ credit_awarded: true, credits_earned_today: 2 }), /\+1 ECHO CREDIT.*2\/5/);
  assert.equal(rewards.progressMessage({ daily_cap_reached: true }), 'DAILY REEL CREDIT CAP REACHED');
});

test('reward messages announce jackpots with their amount', () => {
  const rewards = loadRewards();
  assert.equal(
    rewards.progressMessage({ credit_awarded: true, credits_earned_today: 3, credits_awarded_amount: 20, jackpot: 'big' }),
    'JACKPOT! +20 ECHO CREDITS · 3/5 TODAY',
  );
  assert.equal(
    rewards.progressMessage({ credit_awarded: true, credits_earned_today: 1, credits_awarded_amount: 50, jackpot: 'mega' }),
    'JACKPOT! +50 ECHO CREDITS · 1/5 TODAY',
  );
  assert.match(
    rewards.progressMessage({ credit_awarded: true, credits_earned_today: 1, credits_awarded_amount: 1, jackpot: null }),
    /^\+1 ECHO CREDIT/,
  );
});

test('no reward threshold while the app reports reel rewards off, so the player sends no claim', () => {
  const off = loadRewards({ ECHO_REEL_REWARDS: false });
  assert.equal(off.thresholdMs('image', null), null);
  assert.equal(off.thresholdMs('video', 12000), null);
  // Unknown (the standalone player, or config not loaded yet): unchanged.
  const unknown = loadRewards();
  assert.equal(unknown.thresholdMs('video', 12000), 6000);
});
