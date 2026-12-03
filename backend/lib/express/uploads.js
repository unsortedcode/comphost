import fileUpload from "express-fileupload";
import errs from "../error.js";

const parse = fileUpload({
	limits: { fileSize: 1024 * 1024, files: 4, fields: 10, parts: 14 },
	abortOnLimit: true,
	responseOnLimit: "Certificate files are limited to 1 MB each",
});

/**
 * Multipart uploads, for the few routes that take files (custom certificates).
 * Never global, and only for a signed-in caller: an anonymous request is
 * refused before its body is read, and nobody can send more than a few small
 * files.
 */
export default () => (req, res, next) => {
	if (!res.locals.token) {
		next(new errs.AuthenticationRequiredError("Sign in to upload files"));
		return;
	}
	parse(req, res, next);
};
