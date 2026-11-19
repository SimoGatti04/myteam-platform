-- Current admin-managed photos for small public media resources.
-- Additive only. Exactly one active row exists per resource; replacement
-- overwrites the bytes atomically and deliberately keeps no revision history.
CREATE TABLE current_media_photos (
  resource_type varchar(24) NOT NULL,
  resource_id uuid NOT NULL,
  content_type varchar(32) NOT NULL,
  bytes bytea NOT NULL,
  byte_size integer NOT NULL,
  sha256 char(64) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL,
  PRIMARY KEY (resource_type, resource_id),
  CONSTRAINT current_media_photos_resource_type_valid CHECK (
    resource_type IN ('player', 'poll_candidate')
  ),
  CONSTRAINT current_media_photos_content_type_valid CHECK (
    content_type IN ('image/jpeg', 'image/png', 'image/webp')
  ),
  CONSTRAINT current_media_photos_byte_size_valid CHECK (
    byte_size > 0 AND byte_size <= 3145728
  ),
  CONSTRAINT current_media_photos_bytes_size_match CHECK (
    octet_length(bytes) = byte_size
  ),
  CONSTRAINT current_media_photos_sha256_valid CHECK (
    sha256 ~ '^[0-9a-f]{64}$'
  )
);
