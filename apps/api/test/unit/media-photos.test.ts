import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_MEDIA_PHOTO_BYTES } from "@myteam/contracts";
import { DomainError } from "../../src/platform/errors.js";
import {
  sniffMediaPhotoContentType,
  validateMediaPhotoUpload,
} from "../../src/platform/media-photos.js";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("media photo validation accepts a compact PNG and fingerprints exact bytes", () => {
  const photo = validateMediaPhotoUpload({
    contentType: "image/png",
    contentBase64: ONE_PIXEL_PNG_BASE64,
  });

  assert.equal(photo.contentType, "image/png");
  assert.equal(photo.bytes.toString("base64"), ONE_PIXEL_PNG_BASE64);
  assert.equal(photo.byteSize, photo.bytes.length);
  assert.match(photo.sha256, /^[0-9a-f]{64}$/);
});

test("media photo validation rejects non-canonical base64", () => {
  for (const contentBase64 of ["", "not base64", `${ONE_PIXEL_PNG_BASE64}\n`]) {
    assert.throws(
      () => validateMediaPhotoUpload({ contentType: "image/png", contentBase64 }),
      (error: unknown) => error instanceof DomainError && error.code === "media_photo_invalid_base64",
    );
  }
});

test("media photo validation rejects SVG, HTML and executable payloads", () => {
  for (const content of [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    Buffer.from("<html><script>alert(1)</script></html>"),
    Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]),
    Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  ]) {
    assert.throws(
      () =>
        validateMediaPhotoUpload({
          contentType: "image/png",
          contentBase64: content.toString("base64"),
        }),
      (error: unknown) =>
        error instanceof DomainError && error.code === "media_photo_type_not_supported",
    );
  }
});

test("media photo validation rejects declared/detected MIME mismatch", () => {
  assert.equal(sniffMediaPhotoContentType(Buffer.from(ONE_PIXEL_PNG_BASE64, "base64")), "image/png");
  assert.throws(
    () => validateMediaPhotoUpload({ contentType: "image/jpeg", contentBase64: ONE_PIXEL_PNG_BASE64 }),
    (error: unknown) =>
      error instanceof DomainError && error.code === "media_photo_content_type_mismatch",
  );
});

test("media photo validation enforces the decoded size limit", () => {
  const oversized = Buffer.concat([
    Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"),
    Buffer.alloc(MAX_MEDIA_PHOTO_BYTES),
  ]);
  assert.throws(
    () =>
      validateMediaPhotoUpload({
        contentType: "image/png",
        contentBase64: oversized.toString("base64"),
      }),
    (error: unknown) => error instanceof DomainError && error.code === "media_photo_too_large",
  );
});
