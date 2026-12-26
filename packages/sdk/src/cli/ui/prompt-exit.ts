let takeOver: (() => Error) | undefined;

/**
 * Take over from the exit that follows Ctrl-C at a prompt, for a command that has something to
 * give back before the process ends.
 * @param handler - Starts the exit; the prompt rejects with the error it returns
 * @returns Function that restores the default, which exits at once
 */
export function takeOverPromptExit(handler: () => Error): () => void {
  takeOver = handler;
  return () => {
    if (takeOver === handler) takeOver = undefined;
  };
}

/**
 * End the process because of Ctrl-C at a prompt.
 * @returns What the prompt rejects with, when a command took over the exit
 */
export function exitFromPrompt(): Error {
  if (!takeOver) process.exit(130);
  return takeOver();
}
