-- Optional seller logo shown by templates. Raster data URIs only: SVG can carry script.
alter table seller_profile add column logo text not null default ''
  check (logo = '' or (length(logo) <= 200000 and logo ~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$'));
