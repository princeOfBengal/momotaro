import './LibraryLabel.css';

// Small tag naming the library a series comes from. Renders nothing without a
// name, so callers can pass a lookup result straight through.
export default function LibraryLabel({ name }) {
  if (!name) return null;
  return <span className="library-label" title={`Library: ${name}`}>{name}</span>;
}
