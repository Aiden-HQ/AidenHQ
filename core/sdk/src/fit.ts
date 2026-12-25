/**
 * The longest prefix of `items` whose reply, as `render` writes it, stays within `budget` characters, and the first item left
 * out (`next`), for the cursor that continues there. The first item is always shown, so one row bigger than the budget still
 * goes out whole and the cursor moves past it. A page's rendered length grows with each row added (the first overflow ends the page). `items` may be loaded as it is read (an async iterable): nothing past `next` is.
 */
export async function fitPage<T>(items: Iterable<T> | AsyncIterable<T>, render: (shown: T[]) => string, budget: number): Promise<{ shown: T[]; next?: T }> {
  const shown: T[] = [];
  for await (const item of items) {
    if (shown.length && render([...shown, item]).length > budget) return { shown, next: item };
    shown.push(item);
  }
  return { shown };
}
