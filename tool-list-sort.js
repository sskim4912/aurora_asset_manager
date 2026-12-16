const ToolListSort = (() => {
  const collator = new Intl.Collator('ko', {numeric:true, sensitivity:'base'});
  function sort(items, state, value) {
    if (!state.key) return items.slice();
    return items.slice().sort((a,b) => state.direction * collator.compare(
      String(value(a,state.key) ?? ''), String(value(b,state.key) ?? '')
    ));
  }
  function bind(head, state, onChange) {
    const buttons = [...head.querySelectorAll('[data-sort-key]')];
    function update() {
      for (const button of buttons) {
        const current = button.dataset.sortKey === state.key;
        const cell = button.closest('th');
        if (cell) {
          if (current) cell.setAttribute('aria-sort',state.direction===1?'ascending':'descending');
          else cell.removeAttribute('aria-sort');
        }
        button.dataset.direction = current ? (state.direction===1?'asc':'desc') : '';
        if (!cell) button.setAttribute('aria-pressed',String(current));
      }
    }
    for (const button of buttons) {
      button.onclick = () => {
        const key = button.dataset.sortKey;
        state.direction = key===state.key ? -state.direction : 1;
        state.key = key;
        update();
        onChange();
      };
    }
    update();
  }
  function sortRows(container, state) {
    const entries = [...container.querySelectorAll(':scope > [data-sort-values]')].map(row=>({
      row, values:JSON.parse(row.dataset.sortValues)
    }));
    container.append(...sort(entries,state,(entry,key)=>entry.values[key]).map(entry=>entry.row));
  }
  return {sort,bind,sortRows};
})();
