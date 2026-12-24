/**
 * A rolling tail of streamed output, bounded by total characters, so a long
 * agent run never builds a string past V8's limit. Same behaviour as the
 * tail Sandcastle's built-in providers keep.
 */
/** How many characters of each stream a streamed `exec` keeps by default. */
export declare const MAX_TAIL_CHARS: number;
export declare class BoundedTail {
    private readonly maxChars;
    private readonly separator;
    private readonly items;
    private total;
    constructor(maxChars?: number, separator?: string);
    push(item: string): void;
    toString(): string;
}
