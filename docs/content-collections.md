# Schemas and editor controls

AstroAdmin builds its forms from the collections exported by
`src/content.config.ts`. This page covers how it reads that file, where it
writes entries, and which control each kind of field gets. It assumes the
current content API: loaders from `astro/loaders` and `z` from `astro/zod`.
The pre-Astro 6 form (`src/content/config.ts`, `type: 'content'`) is not
supported.

## How collections are read

AstroAdmin bundles `src/content.config.ts` and evaluates it, so the schema it
sees is the one Astro uses. A schema written as a function
(`schema: ({ image }) => z.object(...)`) is called too.

| Loader | Where entries live | Written as |
|---|---|---|
| `glob({ pattern, base })` | One file per entry under `base` | Frontmatter plus body for `.md`/`.mdx`, plain JSON for `.json` |
| `file('path/to/x.json')` | One JSON file for all entries: an array of objects with an `id` (or `slug`), or an object keyed by entry id | The same file, in the shape it has |

An existing entry is always saved back to its own file, and a new one gets
the extension its loader pattern matches (`.md` first, then `.mdx`, then
`.json`). Writes are atomic (a temporary file, then a rename), so the dev
server never reads a half written file. A save changes only what the editor
changed: keys keep their order, untouched values and `file()` entries keep
their formatting, YAML comments stay, and an unquoted date stays unquoted.
Every Markdown and MDX entry has an editor for the body, including one whose
schema has blocks.

[Translations](./configuration.md#translations) are separate files, so only
`glob()` collections have them. The entries of a `file()` collection show no
language tabs, and deleting one deletes the whole entry.

A form shows an object's fields, or the items of a list when the collection's
schema is a list. An entry that is something else (a string in a keyed `file()`
collection, a list with no schema to describe it) is shown read-only; edit its
file directly.

A change to `src/content.config.ts` is picked up while AstroAdmin runs;
reload the editor tab to see it. On a VM or network mount that does not
deliver file change events, restart AstroAdmin instead.

## Which control a field gets

The control depends on the field's type and, for strings, on its name.
Every row below was rendered from this schema:

```typescript
// src/content.config.ts
import { defineCollection, reference } from 'astro:content';
import { glob, file } from 'astro/loaders';
import { z } from 'astro/zod';

const posts = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/posts' }),
  schema: ({ image }) => z.object({
    title: z.string(),
    summary: z.string().optional(),
    order: z.number().int().min(0).default(0),
    featured: z.boolean().default(false),
    category: z.enum(['news', 'guides']),
    publishDate: z.date(),
    cover: image(),
    coverAlt: z.string().optional(),
    heroImage: z.string().optional(),
    tags: z.array(z.string()).default([]),
    links: z.array(z.object({
      label: z.string(),
      url: z.string(),
    })).default([]),
    seo: z.object({
      title: z.string().optional(),
      description: z.string().optional(),
    }).default({}),
    featuredQuote: reference('testimonials').optional(),
    related: z.array(reference('posts')).default([]),
    testimonialIds: z.array(z.string()).default([]),
  }),
});

const testimonials = defineCollection({
  loader: file('src/content/testimonials.json'),
  schema: z.object({
    id: z.string(),
    quote: z.string(),
    author: z.string(),
  }),
});

export const collections = { posts, testimonials };
```

| Field | Control |
|---|---|
| `title: z.string()` | One-line text input (see [text fields](#text-fields)) |
| `summary: z.string()` | Multi-line text area |
| `order: z.number().int()` | Whole-number input; `.min()` and `.max()` apply |
| `featured: z.boolean()` | Checkbox |
| `category: z.enum([...])` | Drop-down list |
| `publishDate: z.date()` | Date picker (see [dates](#dates)) |
| `cover: image()` | Image picker that saves a path Astro can import (see [images](#images)) |
| `heroImage: z.string()` | Image picker that saves a `/images/...` path |
| `heroVideo: z.string()` | Video picker that saves a `/images/...` path (see [videos](#videos)) |
| `tags: z.array(z.string())` | A list of text inputs that can be added to, removed and reordered |
| `links: z.array(z.object({...}))` | A list of cards; each opens a form for the item |
| `seo: z.object({...})` | The nested fields, grouped under a heading |
| `featuredQuote: reference('testimonials')` | A picker of one `testimonials` entry (see [references](#references)) |
| `related: z.array(reference('posts'))` | A picker of several `posts` entries |
| `testimonialIds: z.array(z.string())` | A picker of several `testimonials` entries, found by name |
| `z.literal(...)` | Nothing visible; the value is kept on save |
| `z.discriminatedUnion(...)` in an array | A block editor (see [blocks](./blocks.md)) |

### Labels and placeholders

A field's label comes from its name: `heroImage` is shown as "Hero Image",
`ctaHref` as "Cta Href". To show something else, give the field a `label`
with zod's `.meta()`:

```typescript
ctaHref: z.string().meta({ label: 'Button link' }),
textColour: z.string().optional().meta({ label: 'Text colour' }),
```

`.meta()` puts its keys into the JSON Schema AstroAdmin reads, and
AstroAdmin uses `label` for every kind of field: inputs, checkboxes, lists,
cards, nested objects, blocks, image and reference pickers. It works before
or after `.optional()` and `.nullable()`. It changes only what the editor
sees; the saved key is still `ctaHref`.

`placeholder` works the same way, for text inputs, text areas, number
inputs and colour fields:

```typescript
ctaHref: z.string().meta({ label: 'Button link', placeholder: '/contact' }),
```

`multiline` chooses between a one-line input and a text area for a text
field (see [text fields](#text-fields)).

### Fields that do not apply to every entry

A collection's form shows every field its schema has. Where one means nothing
to a few entries (the menu label of a page that is never in the menu, the
address of a page with a route of its own), list those entries by slug:

```typescript
navLabel: z.string().meta({ hideFor: ['faq', 'articles'] }),
slug: z.string().meta({ readOnlyFor: ['faq'] }),
```

`hideFor` leaves the field out of the form; `readOnlyFor` shows its value as
text. Either way the entry keeps what it has stored, so a required field stays
valid. A required field with nothing stored is shown all the same, since
nobody could fill it in otherwise, and so is every field of a new entry. The
slug is the one in the editor's address (`help/contact` for a file in a
folder), and the lists work on an entry's own fields, not inside blocks, lists
or nested objects. This changes the form only: it is not a permission.

`.meta()` needs zod 4, which `astro/zod` is on Astro 6 and later. zod 3 has
no `.meta()` and its `.describe()` sets a description, not a label, so on
zod 3 the label is always the formatted name: choose names an editor will
understand.

### Optional text fields

Let an optional text field accept an empty string: write
`z.string().trim().optional()` (or just `z.string().optional()`), not
`z.string().min(1).optional()`, and treat `""` and a missing value the same
in your templates (`{entry.data.caption && ...}`).

An editor who empties a text field leaves `""` in the form. For a field of
the entry itself, an optional `""` is saved as not set. For a field inside a
block, the `""` is saved as it is: optional does not prove that `""` and a
missing value mean the same thing to your site (a `.default()` fills a
missing value in, and a template or a refinement can tell the two apart). So
a block field written as `.min(1).optional()` fails your schema once an
editor empties it. The save still goes through, but the editor is told the
site cannot be published, and the only fix open to them is to type
something.

### Text fields

A string field is a one-line input when any of these holds:

- its name is, or ends with, `title`, `heading`, `name`, `label`, `text`,
  `link`, `href`, `url`, `website`, `email`, `phone`, `slug`, `value`,
  `number`, `alt`, `author`, `role`, `position`, `company`, `organisation`
  (or `organization`), `location`, `city`, `country`, `tag` or `category`;
- it is an identifier: `id`, or a name ending in `Id` or `_id`;
- it is an email address or URL (`z.email()`, `z.url()`), which also gets
  the browser's checking for that format;
- it has a `.max()` under 100.

Every other string is a text area. A name containing `description`,
`content` or `subheading` is always a text area, and so is any field
described as one:

```typescript
title: z.string().describe('textarea'),
```

A text area is as tall as its text, two lines at least, and grows as the
editor types. To choose for yourself, set `multiline` with `.meta()` (zod 4,
like `label` above): `false` makes a one-line input, `true` a text area,
whatever the field's name.

```typescript
attribution: z.string().meta({ multiline: false }),
title: z.string().meta({ multiline: true }),
```

A stored value that holds a line break is always shown in a text area, so
editing it cannot drop the break.

### Colours

A string field whose name contains `color`, `colour` or `background` gets a
colour picker: a swatch and a text box, which is what is saved. Picking from
the swatch writes a hex code (`#1b2a4a`). The text box takes whatever is
typed, so validate the format your site accepts, for example
`z.string().regex(/^#[0-9a-fA-F]{6}$/)`. The box's hint is a hex code; if
your schema accepts other forms, say so with a `placeholder` (above).

A blank colour shows an empty, struck-through swatch, as does a value the
swatch cannot draw (`var(--brand)`, most colour names), so an editor is not
shown a colour the site is not using. A blank the editor leaves alone is
saved as it was stored; one they empty follows the rules for
[optional text fields](#optional-text-fields) (inside a block it can be
`""`), so let your template fall back to its default for both `""` and a
missing value.

### Dates

`z.date()` and `z.coerce.date()` fields get a date picker, and so does a
string field whose name ends in `date` (`pubDate`), `createdAt`,
`updatedAt`, `publishedAt` or `modifiedAt`.

In frontmatter, a date picked for a `z.date()` or `z.coerce.date()` field is
saved as an unquoted YAML date (`publishDate: 2026-01-15`), which Astro reads
as a `Date`, at the top level and inside a nested object, list item or block. A value that has a time of day (`2026-01-15T09:30:00Z`) keeps it
while the day is left alone; the picker edits only the day. A quoted date
stays a quoted string, except in a `z.date()` field, whose build refuses one:
there the next date picked is written unquoted. Use `z.coerce.date()`, which accepts a quoted date,
in a JSON entry: JSON has no date type.

### Images

An `image()` field gets the image picker whatever its name. The picker can
choose from the image library or upload a new file. The file is stored in
`src/content/assets/images/` and the field is saved as a path relative to
the entry's file, which is what `image()` needs: `../assets/images/hero.jpg`
for `src/content/posts/first-post.md`, `../../assets/images/hero.jpg` for
`src/content/posts/2024/first-post.md`. Choosing an image from
`public/images/` copies it into that folder first. If your config sets
`git.paths`, include `src/content/` (or that folder) so Publish commits the
images; the default does.

A plain `z.string()` field gets the image picker when its name is, or ends
with, `image`, `photo`, `logo`, `icon`, `avatar`, `thumbnail`, `banner`,
`background` or `src`. Its uploads go to `public/images/`, and the field is
saved as `/images/<file>`, which the site serves from `public/`. Astro
serves files in `public/` as they are; render the string through
[`CmsImage`](./optimised-images.md) to give visitors resized AVIF and WebP
variants instead of the original upload.

The picker also offers an alt text box, saved next to the image as
`<field>Alt` (`coverAlt` for `cover`), or as `<field>_alt` in an entry that
already has that key. Declare that field in the schema,
as above, or Astro leaves it out of `entry.data`. When the schema declares
an alt field for the image, the picker's own alt box is hidden and the
declared field is shown instead. These count: `<field>Alt` or `<field>_alt`;
for a field ending in `image`, the same name without it (`bannerAlt`,
`banner_alt` or `banneralt` beside `bannerImage`); and a plain `alt` when it
is the only image field in the object (a gallery item's `{ src, alt }`).

A list of objects that each have a `src` (`z.array(z.object({ src, alt }))`)
is edited as a gallery.

### Videos

A `z.string()` field whose name ends with `video` (`heroVideo`,
`backgroundVideo`), or that sets `format` or `widget` to `'video'`, gets a
video picker, unless it is a `.url()` field or an `image()`. Its value stays
in a visible text box, so a link or an embed id can still be typed. It works like the image picker but offers only the library's
videos: MP4 or WebM, at most 20MB each. The file goes to `public/images/` and
the field is saved as `/images/<file>.mp4`. Render it with
[`CmsVideo`](./videos.md).

### References

`reference('testimonials')` is a picker of one entry of that collection and
saves the entry's id; `z.array(reference('posts'))` is a picker of several.
Astro turns each id into `{ collection, id }`, which `getEntry` and
`getEntries` accept.

A list of strings named `<name>Ids` is also a picker, when a collection named
`<name>s`, `<name>`, `<name>es` or, for a name ending in `y`, its `ies`
plural (`categoryIds` for `categories`) is declared. Otherwise it is a plain
list of text inputs. Here the site looks the ids up itself:

```astro
---
import { getEntries, getEntry } from 'astro:content';

const post = await getEntry('posts', 'first-post');
const featured = post.data.featuredQuote && await getEntry(post.data.featuredQuote);
const quotes = await getEntries(
  post.data.testimonialIds.map((id) => ({ collection: 'testimonials', id })),
);
---
{featured && <blockquote>{featured.data.quote}</blockquote>}
{quotes.map((quote) => <blockquote>{quote.data.quote}</blockquote>)}
```

## Validation

A save always writes the file, even when the entry does not match its
schema; the editor marks the fields that are wrong, including a required
`image()` left empty. Publishing is stricter:
the site's own Astro build must accept the content before anything is pushed.
See [Git and publishing](./configuration.md#git-and-publishing).
