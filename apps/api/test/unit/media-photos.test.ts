import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { MAX_MEDIA_PHOTO_BYTES } from "@myteam/contracts";
import { DomainError } from "../../src/platform/errors.js";
import {
  sniffMediaPhotoContentType,
  validateMediaPhotoUpload,
} from "../../src/platform/media-photos.js";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("media photo validation accepts a compact PNG and fingerprints exact bytes", async () => {
  const photo = await validateMediaPhotoUpload({
    contentType: "image/png",
    contentBase64: ONE_PIXEL_PNG_BASE64,
  });

  assert.equal(photo.contentType, "image/png");
  assert.equal(photo.bytes.toString("base64"), ONE_PIXEL_PNG_BASE64);
  assert.equal(photo.byteSize, photo.bytes.length);
  assert.match(photo.sha256, /^[0-9a-f]{64}$/);
});

test("media photo validation rejects non-canonical base64", async () => {
  for (const contentBase64 of ["", "not base64", `${ONE_PIXEL_PNG_BASE64}\n`]) {
    await assert.rejects(
      validateMediaPhotoUpload({ contentType: "image/png", contentBase64 }),
      (error: unknown) => error instanceof DomainError && error.code === "media_photo_invalid_base64",
    );
  }
});

test("media photo validation rejects SVG, HTML and executable payloads", async () => {
  for (const content of [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    Buffer.from("<html><script>alert(1)</script></html>"),
    Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]),
    Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  ]) {
    await assert.rejects(
      validateMediaPhotoUpload({
        contentType: "image/png",
        contentBase64: content.toString("base64"),
      }),
      (error: unknown) =>
        error instanceof DomainError && error.code === "media_photo_type_not_supported",
    );
  }
});

test("media photo validation rejects declared/detected MIME mismatch", async () => {
  assert.equal(sniffMediaPhotoContentType(Buffer.from(ONE_PIXEL_PNG_BASE64, "base64")), "image/png");
  await assert.rejects(
    validateMediaPhotoUpload({ contentType: "image/jpeg", contentBase64: ONE_PIXEL_PNG_BASE64 }),
    (error: unknown) =>
      error instanceof DomainError && error.code === "media_photo_content_type_mismatch",
  );
});

test("media photo validation enforces the decoded size limit", async () => {
  const oversized = Buffer.concat([
    Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"),
    Buffer.alloc(MAX_MEDIA_PHOTO_BYTES),
  ]);
  await assert.rejects(
    validateMediaPhotoUpload({
      contentType: "image/png",
      contentBase64: oversized.toString("base64"),
    }),
    (error: unknown) => error instanceof DomainError && error.code === "media_photo_too_large",
  );
});


test("media photo validation fully decodes supported raster formats", async () => {
  const png = Buffer.from(ONE_PIXEL_PNG_BASE64, "base64");
  const jpeg = await sharp({
    create: { width: 1, height: 1, channels: 3, background: "black" },
  }).jpeg().toBuffer();
  const webp = await sharp({
    create: { width: 1, height: 1, channels: 3, background: "black" },
  }).webp().toBuffer();

  for (const [contentType, bytes] of [
    ["image/png", png],
    ["image/jpeg", jpeg],
    ["image/webp", webp],
  ] as const) {
    const photo = await validateMediaPhotoUpload({ contentType, contentBase64: bytes.toString("base64") });
    assert.equal(photo.contentType, contentType);
    assert.deepEqual(photo.bytes, bytes);
  }
});

test("media photo validation decodes the complete image and keeps resource bounds", async () => {
  const validPng = Buffer.from(ONE_PIXEL_PNG_BASE64, "base64");
  const truncatedPng = validPng.subarray(0, 30);
  await assert.rejects(
    validateMediaPhotoUpload({ contentType: "image/png", contentBase64: truncatedPng.toString("base64") }),
    (error: unknown) => error instanceof DomainError && error.code === "media_photo_type_not_supported",
  );

  const tooWide = await sharp({
    create: { width: 4097, height: 1, channels: 3, background: "black" },
  }).png().toBuffer();
  await assert.rejects(
    validateMediaPhotoUpload({ contentType: "image/png", contentBase64: tooWide.toString("base64") }),
    (error: unknown) => error instanceof DomainError && error.code === "media_photo_type_not_supported",
  );

  const tooManyPixels = await sharp({
    create: { width: 4096, height: 4097, channels: 3, background: "black" },
  }).png().toBuffer();
  await assert.rejects(
    validateMediaPhotoUpload({ contentType: "image/png", contentBase64: tooManyPixels.toString("base64") }),
    (error: unknown) => error instanceof DomainError && error.code === "media_photo_type_not_supported",
  );
});
