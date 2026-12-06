-- Campera con cierre: el frente en dos mitades (izquierda y derecha de quien la usa).
alter table pattern_pieces drop constraint if exists pattern_pieces_kind_check;
alter table pattern_pieces
  add constraint pattern_pieces_kind_check
  check (kind in ('frente', 'espalda', 'manga_izq', 'manga_der', 'pierna_izq', 'pierna_der', 'frente_izq', 'frente_der', 'otra'));
