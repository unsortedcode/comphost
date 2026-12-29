/** A file's text as a text area holds it: with plain line breaks. */
export const lf = (text: string) => text.replace(/\r\n/g, "\n");

/** Text edited in a text area, with the line endings of the file it came from. */
export const likeFile = (text: string, file: string) => {
	if (lf(text) === lf(file)) return file;
	return file.includes("\r\n") ? lf(text).replace(/\n/g, "\r\n") : text;
};
