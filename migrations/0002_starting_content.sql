-- Starting content so the public site isn't empty on day one. Everything here can be edited
-- or deleted from the admin pages later. Contact details stay blank until the owners fill them in.

INSERT INTO settings (key, value, updated_at) VALUES
('contact', '{"email":"","phone":"","facebook":"","instagram":"","tiktok":"","address":"","hours":""}', 1796083200000),
('site', '{"announcement":"","inquiriesOpen":true,"currency":"PHP","aboutStory":"Sura started with a simple idea: a lot of good businesses still aren''t online, and the ones that are often get stuck with a store builder that can only do one thing. We build real websites for those businesses, talk to them the whole way through, and keep helping after launch."}', 1796083200000),
('inquiry', '{"budgets":["Not sure yet","Under 10,000","10,000 to 25,000","25,000 to 50,000","50,000 and up"],"timelines":["No rush","Within a month","Within 2 weeks","As soon as possible"]}', 1796083200000);

INSERT INTO templates (id, slug, name, category, summary, description, layout, palette, font, features, pages, tags, status, featured, sort, created_at, updated_at) VALUES
('tpl_pantry', 'pantry', 'Pantry', 'Food & Drink',
 'A menu-first site for cafés, bakeries and small restaurants.',
 'Customers mostly want three things from a food place: what''s on the menu, when you''re open, and how to get there. Pantry puts those up front. The menu is split into categories, prices are easy to change, and there''s a button that opens your ordering chat or phone number.',
 'menu', '{"bg":"#f4ede4","surface":"#fffaf3","text":"#2b1f17","accent":"#a5532c"}', 'serif',
 '["Menu with categories","Opening hours","Map and directions","Order by chat or call","Photo gallery"]',
 '["Home","Menu","About","Visit us"]', '["cafe","bakery","restaurant","milk tea"]', 'published', 1, 1, 1796083200000, 1796083200000),
('tpl_stall', 'stall', 'Stall', 'Retail',
 'A small online store with a catalog, search and order requests.',
 'For shops that sell on Facebook or Instagram today and want their own place online. Products have photos, prices and stock labels. Customers can search, filter and send an order request, and you confirm it the way you already do. Online payment can be added later.',
 'shop', '{"bg":"#f3f3f1","surface":"#ffffff","text":"#151515","accent":"#2f5d50"}', 'sans',
 '["Product catalog","Search and filters","Product pages","Order requests","Stock labels"]',
 '["Home","Shop","Product","About","Contact"]', '["store","clothing","online selling","products"]', 'published', 1, 2, 1796083200000, 1796083200000),
('tpl_chair', 'chair', 'Chair', 'Beauty & Wellness',
 'Services, prices and booking requests for salons, barbers and spas.',
 'Your price list, your people and a booking request form in one place. Clients pick a service and a preferred time, and you get the request with everything you need to confirm it.',
 'booking', '{"bg":"#efe9e6","surface":"#faf6f4","text":"#2a2224","accent":"#8c5a6a"}', 'serif',
 '["Services and prices","Booking requests","Staff profiles","Gallery","Client reviews"]',
 '["Home","Services","Book","Our team","Gallery"]', '["salon","barber","spa","nails"]', 'published', 1, 3, 1796083200000, 1796083200000),
('tpl_toolbox', 'toolbox', 'Toolbox', 'Services',
 'For repair, cleaning and home service businesses that work by quote.',
 'Shows what you fix, where you go and how to reach you fast. A quote request form asks the right questions up front, so you don''t have to go back and forth before giving a price.',
 'service', '{"bg":"#eef0f2","surface":"#ffffff","text":"#14191f","accent":"#d9822b"}', 'sans',
 '["Service list","Areas covered","Quote request form","Before and after photos","Tap to call"]',
 '["Home","Services","Our work","Get a quote"]', '["repair","aircon","cleaning","plumbing","contractor"]', 'published', 0, 4, 1796083200000, 1796083200000),
('tpl_frame', 'frame', 'Frame', 'Creative',
 'A portfolio for photographers, designers and other creatives.',
 'Big images, short case pages and an inquiry form that asks for dates and budget. Built to make your work the main thing on the page.',
 'portfolio', '{"bg":"#111111","surface":"#1a1a1a","text":"#f2f2ee","accent":"#d8d2c4"}', 'sans',
 '["Project gallery","Case pages","About and rates","Inquiry form"]',
 '["Home","Work","Project","About","Contact"]', '["photographer","designer","artist","videographer"]', 'published', 1, 5, 1796083200000, 1796083200000),
('tpl_checkup', 'checkup', 'Checkup', 'Health',
 'Clinic hours, doctors and appointment requests for small clinics.',
 'Patients can see who''s in on which day, what the clinic offers, and send an appointment request. Calm colors and big text so it''s easy to read for everyone.',
 'booking', '{"bg":"#eef4f3","surface":"#ffffff","text":"#13302c","accent":"#2f8f83"}', 'sans',
 '["Doctors and schedules","Services","Appointment requests","Clinic hours","Patient FAQ"]',
 '["Home","Doctors","Services","Book a visit"]', '["clinic","dental","optical","vet"]', 'published', 0, 6, 1796083200000, 1796083200000),
('tpl_launch', 'launch', 'Launch', 'Starter',
 'One page that says who you are, what you offer and how to reach you.',
 'The fastest way to get online. Good for any business that needs a clean page to share instead of a social media link. It can grow into a bigger site later without starting over.',
 'landing', '{"bg":"#f5f5f2","surface":"#ffffff","text":"#121314","accent":"#121314"}', 'sans',
 '["Single page","About section","Services or products","Contact buttons","Social links"]',
 '["Home"]', '["starter","one page","small business","any"]', 'published', 1, 7, 1796083200000, 1796083200000),
('tpl_stay', 'stay', 'Stay', 'Hospitality',
 'Rooms, photos and booking inquiries for small resorts and inns.',
 'Guests want to see the rooms, the rates and the way there. Stay gives each room its own page and sends booking inquiries straight to you.',
 'booking', '{"bg":"#eef1ec","surface":"#fbfcf9","text":"#1d2a22","accent":"#5d7d5a"}', 'serif',
 '["Room pages","Rates","Booking inquiries","Gallery","Location and directions"]',
 '["Home","Rooms","Gallery","Book","Getting here"]', '["resort","inn","homestay","beach"]', 'published', 0, 8, 1796083200000, 1796083200000),
('tpl_class', 'class', 'Class', 'Education',
 'Courses, schedules and enrollment for tutors and training centers.',
 'List your classes with schedules and fees, introduce your teachers, and let parents or students send an enrollment form.',
 'service', '{"bg":"#f1f0f7","surface":"#ffffff","text":"#1c1a2e","accent":"#5b54a8"}', 'sans',
 '["Course list","Schedules and fees","Teacher profiles","Enrollment form"]',
 '["Home","Courses","Teachers","Enroll"]', '["tutorial","school","training","review center"]', 'published', 0, 9, 1796083200000, 1796083200000);

INSERT INTO faqs (id, question, answer, category, sort, created_at, updated_at) VALUES
('faq_1', 'What does Sura do?', 'We build websites for businesses, mostly ones that aren''t online yet or only have a social media page. That can be a simple one-page site, an online store, a booking site, or something more custom.', 'General', 1, 1796083200000, 1796083200000),
('faq_2', 'I don''t have a website at all. Where do I start?', 'Look through the templates and pick one that feels close to your business, or skip that and just tell us what you do. Send an inquiry and we''ll talk it through with you.', 'General', 2, 1796083200000, 1796083200000),
('faq_3', 'Do I have to use one of the templates?', 'No. Templates are a starting point so you can see what''s possible. We can change anything, mix ideas from different ones, or build from scratch.', 'Templates', 3, 1796083200000, 1796083200000),
('faq_4', 'How much does a website cost?', 'It depends on how many pages and features you need. After you send an inquiry we''ll give you a quote before any work starts. Asking is free.', 'Pricing', 4, 1796083200000, 1796083200000),
('faq_5', 'Why do I need an account?', 'Your account is where your project lives. You can chat with us, see progress, check the preview of your site, approve designs and ask for changes, all in one place instead of scattered across messages.', 'Your account', 5, 1796083200000, 1796083200000),
('faq_6', 'Can I add features after the site is done?', 'Yes. That''s a big part of why we do this. Your site isn''t locked into one store builder, so you can ask for new pages or features any time from your project page.', 'Your account', 6, 1796083200000, 1796083200000),
('faq_7', 'How long does it take?', 'A simple site is usually the quickest. Stores and booking sites take longer. We''ll agree on a target date with you once the scope is clear.', 'Pricing', 7, 1796083200000, 1796083200000),
('faq_8', 'Who owns the website when it''s done?', 'You do. Your domain, your content and your accounts are yours. We keep the logins in your project''s vault so you always know where they are.', 'General', 8, 1796083200000, 1796083200000);

INSERT INTO posts (id, slug, kind, title, summary, body, version, pinned, status, published_at, created_at, updated_at) VALUES
('post_1', 'sura-is-open', 'announcement', 'Sura is open',
 'New website, client accounts, project pages and a template store.',
 'We rebuilt the whole site.

What''s new:
- Template store with search and filters, so you can see what your website could look like.
- Client accounts. Sign up, send an inquiry and follow it from your own page.
- Project pages with progress, scope, design notes, preview, approvals and a chat with the team.
- A Message the team chat for anything else.
- Light and dark mode.

If something looks off or doesn''t work, tell us from the chat in your account.',
 '1.0', 1, 'published', 1796083200000, 1796083200000, 1796083200000);
