-- Temporary PIN assigned by an admin: the user must replace it on first tablet sign-in. Additive only.
ALTER TABLE `User`
  ADD COLUMN `pinMustChange` BOOLEAN NOT NULL DEFAULT false;
