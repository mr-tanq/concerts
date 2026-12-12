-- Removes only the derived similarity cache and its two RPCs.
begin;
drop function public.lde_similarity_put(text,text,text,jsonb);
drop function public.lde_similarity_read();
drop table lde.similarity_cache;
commit;
