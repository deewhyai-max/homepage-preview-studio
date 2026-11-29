ALTER TABLE public.render_jobs DROP CONSTRAINT render_jobs_aspect_check;
ALTER TABLE public.render_jobs ADD CONSTRAINT render_jobs_aspect_check CHECK (aspect IN ('9:16', '16:9', '16:10'));
ALTER TABLE public.render_jobs ALTER COLUMN aspect SET DEFAULT '16:10';