-- Piezas extra con nombre (capucha, cuello alto, cintura, puño, bolsillo…):
-- se guardan con kind = 'otra' y su nombre (la columna name ya existía).
-- copies = cuántas se cortan por prenda (dos puños, dos bolsillos).
alter table pattern_pieces add column if not exists copies smallint not null default 1;
alter table pattern_pieces drop constraint if exists pattern_pieces_copies_check;
alter table pattern_pieces add constraint pattern_pieces_copies_check check (copies between 1 and 10);
