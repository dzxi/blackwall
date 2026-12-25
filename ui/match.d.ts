export interface Entry { name: string; aliases?: string[]; args?: string; summary: string; group: string; support: string; note?: string; choices?: string[] }
export interface Hit { value: string; text: string; about: string; entry?: Entry; file?: boolean }
export function menuFor(line: string, all: Entry[]): Hit[];
export function mentionOf(text: string): string | undefined;
export function filesFor(text: string, files: string[]): Hit[];
