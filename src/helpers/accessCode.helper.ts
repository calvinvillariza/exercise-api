/** The code is all that protects visitors' details, so a very short one that
 * could be guessed is treated as not set. */
export const MIN_CODE_LENGTH = 8;

export const isUsableCode = (code: string) => code.length >= MIN_CODE_LENGTH;
