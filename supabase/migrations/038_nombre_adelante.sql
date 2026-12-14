-- Nombre adelante, independiente del nombre de atrás.
-- Por artículo del pedido: si el cliente tiene que cargarlo.
alter table order_article_requirements add column if not exists requires_front_name boolean not null default false;
-- Por prenda: el nombre que va en el frente.
alter table order_items add column if not exists front_name text;
