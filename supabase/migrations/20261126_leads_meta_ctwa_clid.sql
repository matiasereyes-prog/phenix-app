alter table public.leads add column if not exists meta_ctwa_clid text;
comment on column public.leads.meta_ctwa_clid is 'Click ID del anuncio de Meta "clic a WhatsApp" (referral.ctwa_clid), para atribución y eventos de conversión';
