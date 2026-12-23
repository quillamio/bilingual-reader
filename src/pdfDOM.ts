// WebIDL collections in the SDT window may deny access to Symbol.iterator.
export function indexed<T>(values: ArrayLike<T>): T[] {
  const result: T[] = [];
  for (let i = 0; i < values.length; i++) result.push(values[i]);
  return result;
}
