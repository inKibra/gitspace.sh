// What a workspace and its branch are called when somebody only said what they want.
const NAME_CHARACTERS = 60;

/** The first sentence of `words`, as much of it as a name holds. */
export function nameFrom(words: string): string {
  const said = words.replace(/\s+/gu, ' ').trim();
  const sentence = (/^.{10,}?[.!?…](?=\s)/u.exec(said)?.[0] ?? said).replace(/[\s?!.…]+$/u, '');
  return sentence.length <= NAME_CHARACTERS ? sentence : sentence.slice(0, NAME_CHARACTERS).replace(/\s+\S*$/u, '');
}

/** The branch of a workspace called `name`, none of `taken`. */
export function branchFrom(name: string, taken: readonly string[] = []): string {
  const plain = name.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f'’]/gu, '').replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '') || 'work';
  let branch = plain;
  for (let next = 2; taken.includes(branch); next++) branch = `${plain}-${next}`;
  return branch;
}
