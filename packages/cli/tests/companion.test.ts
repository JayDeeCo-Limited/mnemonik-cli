import { expect, it, vi } from 'vitest';
import type { GrantStatus } from '../src/auth/status.js';
import { ADD_COMPANION, chooseCompanion, type CompanionChoice } from '../src/install/companion.js';

const choose = (more: Partial<CompanionChoice> & { plan?: boolean }) => {
  const { plan, ...rest } = more;
  const ask = vi.fn(async () => ADD_COMPANION);
  const account = vi.fn(
    async () =>
      ({
        account: 'a',
        grants: [],
        ...(plan === undefined ? {} : { companion: plan }),
      }) as GrantStatus
  );
  return {
    ask,
    account,
    answer: chooseCompanion({
      requested: false,
      hermes: true,
      installed: false,
      account,
      ask,
      ...rest,
    }),
  };
};

it('offers Companion only when the plan includes it, and adds it only on a yes', async () => {
  const offered = choose({ plan: true });
  expect(await offered.answer).toEqual({ add: true });
  expect(offered.ask).toHaveBeenCalledOnce();
  expect(await choose({ plan: true, ask: async () => 'Not now' }).answer).toEqual({ add: false });
  // A free plan, and a server that does not say, are never asked about it.
  for (const plan of [false, undefined]) {
    const quiet = choose({ plan });
    expect(await quiet.answer).toEqual({ add: false });
    expect(quiet.ask).not.toHaveBeenCalled();
  }
  const offline = choose({ account: async () => Promise.reject(new Error('offline')) });
  expect(await offline.answer).toEqual({ add: false });
});

it('never adds it unasked: not without a person, and not without Hermes', async () => {
  const unattended = choose({ plan: true, ask: undefined });
  expect(await unattended.answer).toEqual({ add: false });
  expect(unattended.account).not.toHaveBeenCalled();
  expect(await choose({ plan: true, hermes: false }).answer).toEqual({ add: false });
});

it('adds it when named, unless the plan does not include it, and says why not', async () => {
  expect(await choose({ requested: true, plan: true, ask: undefined }).answer).toEqual({
    add: true,
  });
  // The server refuses an account without it, so a plan that could not be read is no reason to stop.
  expect(await choose({ requested: true, ask: undefined }).answer).toEqual({ add: true });
  expect(await choose({ requested: true, plan: false }).answer).toEqual({
    add: false,
    notice: 'Mnemonik Companion was not added. It is included in paid plans only.',
  });
  expect((await choose({ requested: true, hermes: false }).answer).notice).toContain(
    'to Hermes Agent only'
  );
});

it('keeps an installation that already has it, without asking again', async () => {
  const kept = choose({ installed: true, plan: false });
  expect(await kept.answer).toEqual({ add: true });
  expect(kept.ask).not.toHaveBeenCalled();
});
