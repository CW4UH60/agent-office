import type { WorkerAccessState } from '../../../shared/protocol';
import type { Slice } from '../store';

declare module '../store' {
  interface Store {
    /** Whose the workers on your floor are, and who else may use each (☰ → 🤝 Sharing). The office's own aren't in it. */
    workerAccess: WorkerAccessState;
    /** Your visitor code: when it was made (unset: you have none), and the code itself just after you made one. */
    visitorCode: { made?: number; code?: string };
  }
  interface Topics {
    workerAccess: true;
  }
}

export const workerAccess: Slice = {
  init(s) {
    s.workerAccess = {};
    s.visitorCode = {};
  },
  on: {
    accessCode(s, m) {
      s.visitorCode = { made: m.made, code: m.code };
      return ['workerAccess'];
    },
    workerAccess(s, m) {
      s.workerAccess = m.workers;
      return ['workerAccess'];
    },
  },
  enter(s, v) {
    s.workerAccess = v.workerAccess ?? {};
    return ['workerAccess'];
  },
};
