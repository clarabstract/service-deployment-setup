import { createInterface } from 'node:readline/promises';
import type { ReadStream } from 'node:tty';
import select from '@inquirer/select';
import type { World } from './world.ts';

/** How long nobody may have typed before what was typed counts as all of it. */
const QUIET_MS = 150;
const CTRL_C = '\u0003';
/** A no-break space. The list jumps to the choice whose name starts with what is typed, so without this `yes` and Enter would pick one. */
const UNTYPEABLE = '\u00a0';

/** The owner at the keyboard. `stop` is aborted when they press Ctrl+C at a prompt, or end the input. */
export function terminal(input: ReadStream, output: NodeJS.WritableStream, stop: AbortController): Pick<World, 'ask' | 'choose'> {
  /**
   * Drops what was typed before the prompt that follows, such as an Enter meant for another window. It leaves the input raw and
   * flowing for that prompt: on Windows, one that is paused and resumed right here hears no key any more.
   */
  const discardTypeAhead = (): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        input.off('data', drop).off('end', done);
        stop.signal.removeEventListener('abort', done);
        resolve();
      };
      const drop = (typed: Buffer | string): void => {
        if (String(typed).includes(CTRL_C)) return stop.abort();
        timer.refresh();
      };
      const timer = setTimeout(done, QUIET_MS);
      stop.signal.addEventListener('abort', done);
      input.setRawMode(true);
      input.on('data', drop).once('end', done).resume();
    });
  /** Whether somebody is there to be asked. */
  const isReady = async (): Promise<boolean> => {
    if (!input.isTTY || stop.signal.aborted) return false;
    await discardTypeAhead();
    if (!input.readableEnded && !stop.signal.aborted) return true;
    input.setRawMode(false);
    input.pause();
    return false;
  };

  return {
    async ask(question) {
      if (!(await isReady())) return '';
      const lines = createInterface({ input, output, terminal: true });
      lines.once('SIGINT', () => stop.abort());
      try {
        // The end of the input, as from Ctrl+D, is no answer. Without this, Node would end the run there and then.
        const ended = new Promise<string>((resolve) => lines.once('close', () => resolve('')));
        return await Promise.race([lines.question(question, { signal: stop.signal }), ended]);
      } catch {
        return '';
      } finally {
        lines.close();
      }
    },
    async choose(question, choices, noLongerAsked) {
      if (noLongerAsked?.aborted || !(await isReady()) || noLongerAsked?.aborted) return undefined;
      try {
        return await select(
          {
            message: question,
            choices: choices.map(({ value, name }) => ({ value, name: UNTYPEABLE + name, short: name })),
            loop: false,
            theme: { indexMode: 'number' },
          },
          { input, output, signal: noLongerAsked === undefined ? stop.signal : AbortSignal.any([stop.signal, noLongerAsked]) },
        );
      } catch (error) {
        if (!(error instanceof Error) || !['ExitPromptError', 'AbortPromptError'].includes(error.name)) throw error;
        if (!noLongerAsked?.aborted) stop.abort();
        return undefined;
      }
    },
  };
}
