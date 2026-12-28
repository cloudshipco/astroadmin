/**
 * How a collection's name is shown to an editor: the entry picker's group
 * heading, the "+ New …" option, the new-entry modal and the virtual-page
 * panel.
 *
 * A collection's name is its key in the site's content config, so it is
 * usually camelCase. It used to be shown with only its first letter raised,
 * which ran the words together ("AnnouncementBanner"; upper-cased by the
 * picker's heading style, "ANNOUNCEMENTBANNER"). It now goes through
 * humanizeName, as field labels do: "Announcement banner".
 */
import { humanizeName } from './form-generator.js';

export function collectionLabel(name) {
  return humanizeName(name);
}

/** The label for one entry, for "+ New Article…". A naive singular: -ies, -s. */
export function singularCollectionLabel(name) {
  const label = collectionLabel(name);
  if (label.endsWith('ies')) return label.slice(0, -3) + 'y';
  if (label.endsWith('s')) return label.slice(0, -1);
  return label;
}
