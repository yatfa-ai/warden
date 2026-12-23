// Ready-made test machines. Each fixture takes a lab (see lab.mjs) and fills it; scenarios and
// `ui start --fixture <name>` both use them, so a walk done by hand and a recorded scenario see the
// same world.
//
//   standard  local machine + SSH machine "box", each with 2 unnamed running shells, 1 named running
//             shell and 34 stopped saved sessions; SSH machine "empty" with nothing at all; SSH machine
//             "flaky" with 1 named running shell that can be made unreachable (machine.down()/up()).
//   minimal   local machine with 2 unnamed running shells and nothing else (the WARDEN-2227 bug shape).
//   remote    like minimal, on SSH machine "box".
//   bare      nothing at all (a scenario builds its own machines).

export const FIXTURES = {
  async bare() { return {}; },

  async minimal(lab) {
    lab.local.shell(); lab.local.shell();
    lab.flush();
    return { local: lab.local };
  },

  async remote(lab) {
    const box = await lab.ssh('box');
    box.shell(); box.shell();
    lab.flush();
    return { box };
  },

  async standard(lab) {
    const out = { local: lab.local };
    out.box = await lab.ssh('box');
    out.empty = await lab.ssh('empty');
    out.flaky = await lab.ssh('flaky');
    for (const m of [lab.local, out.box]) {
      m.shell(); m.shell();
      m.shell({ name: 'build watcher' });
      m.stopped(34, { prefix: 'old' });
    }
    out.flaky.shell({ name: 'flaky worker' });
    lab.flush();
    return out;
  },
};

export function fixtureNames() { return Object.keys(FIXTURES); }
