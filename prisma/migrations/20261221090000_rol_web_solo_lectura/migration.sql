-- Rol de solo lectura para la web pública (popicert-web).
--
-- La web pública no tiene la clave de firma, pero con permisos de escritura en
-- la base de datos podría hacer daño igualmente: volver a poner una lista de
-- estado firmada antigua (deshace revocaciones y sigue verificando), cambiar
-- el nombre de una formación o una plantilla para que el admin firme lo suyo
-- la próxima vez, o tocar la auditoría. Con este rol solo puede leer.
--
-- Se crea sin contraseña, así que no puede entrar hasta que se le ponga una
-- (docs/despliegue.md): falla cerrado. Los roles son de todo el servidor, por
-- eso solo se crea si no existe.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'popicert_web') THEN
    CREATE ROLE popicert_web LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO popicert_web;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO popicert_web;
-- Y las tablas que creen las migraciones siguientes (las crea el mismo usuario que esta).
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO popicert_web;
