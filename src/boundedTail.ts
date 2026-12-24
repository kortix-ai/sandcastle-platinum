/**
 * A rolling tail of streamed output, bounded by total characters, so a long
 * agent run never builds a string past V8's limit. Same behaviour as the
 * tail Sandcastle's built-in providers keep.
 */

/** How many characters of each stream a streamed `exec` keeps by default. */
export const MAX_TAIL_CHARS = 64 * 1024;

export class BoundedTail {
  private readonly items: string[] = [];
  private total = 0;

  constructor(
    private readonly maxChars: number = MAX_TAIL_CHARS,
    private readonly separator = "",
  ) {}

  push(item: string): void {
    const bounded =
      item.length > this.maxChars ? item.slice(item.length - this.maxChars) : item;
    this.total += bounded.length + (this.items.length > 0 ? this.separator.length : 0);
    this.items.push(bounded);
    while (this.total > this.maxChars && this.items.length > 1) {
      const dropped = this.items.shift();
      if (dropped === undefined) {
        break;
      }
      this.total -= dropped.length + this.separator.length;
    }
  }

  toString(): string {
    return this.items.join(this.separator);
  }
}
