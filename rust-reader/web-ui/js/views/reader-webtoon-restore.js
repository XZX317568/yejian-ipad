// Keep a semantic page position through image/layout changes. There is no
// polling or grace period: a geometry change corrects it, new input releases it.
export function createWebtoonRestore({ stage, geometry, fraction, isCurrent }) {
  let active = true;
  let previous;
  let expectedTop;
  const release = () => { active = false; };
  const live = () => {
    if (!isCurrent()) release();
    return active;
  };
  const changed = value => !previous || Math.abs(value.top - previous.top) > 0.01
    || Math.abs(value.height - previous.height) > 0.01;
  const apply = value => {
    previous = value;
    stage.scrollTop = Math.max(0, value.top + value.height * fraction);
    // The browser can clamp at the document boundaries or round subpixels.
    expectedTop = stage.scrollTop;
  };
  return {
    release,
    sync() {
      if (!live()) return;
      const value = geometry();
      if (value && changed(value)) apply(value);
    },
    handlesScroll() {
      if (!live()) return false;
      const value = geometry();
      if (!value) return true;
      // Native scroll anchoring may emit a scroll before the load/resize callback.
      if (changed(value)) { apply(value); return true; }
      if (Math.abs(stage.scrollTop - expectedTop) <= 1) return true;
      release();
      return false;
    },
  };
}

// The original reader/edition/section is already checked by openReader. An
// explicit confirmation of the same original page retains its local fraction;
// a changed count, different page or inconsistent index starts at page top.
export function confirmedResumeFraction(position, chosen, pages) {
  if (!(position.count > 0 && position.count === pages.length)
      || chosen !== position.page || !Number.isSafeInteger(chosen)
      || chosen < 0 || chosen >= pages.length
      || (pages[chosen]?.index ?? chosen) !== chosen) return 0;
  return position.fraction;
}
