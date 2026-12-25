import { EXIT, SetupError } from '../setup-error.ts';

/** Something a stranger could use to get in. The service is closed before the run ends. */
export class WayIn extends SetupError {
  constructor(message: string) {
    super(EXIT.checkFailed, message);
  }
}
