/** What a call to the server answers. */
export type Answer<T> = { status: 'ok'; value: T } | { status: 'error'; error: Error };

/** A call's value; its error is thrown, for `refusalOf` to word. */
export async function valueOf<T>(request: Promise<Answer<T>>): Promise<T> {
  const answer = await request;
  if (answer.status === 'error') throw answer.error;
  return answer.value;
}
