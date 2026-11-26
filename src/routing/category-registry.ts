export interface Category {
  key: string;
  termId: number;
  slug: string;
  taxonomy: 'category';
  parentId: number;
  parentKey?: string;
  eligibility: 'assignment' | 'hierarchy';
}

export function uniqueIndex<T, Key>(items: readonly T[], keyOf: (item: T) => Key): Map<Key, T> {
  const index = new Map<Key, T>();
  for (const item of items) {
    const key = keyOf(item);
    if (index.has(key)) throw new Error('Duplicate routing policy identity');
    index.set(key, item);
  }
  return index;
}

export function categoryRegistry(categories: readonly Category[]): Map<string, Category> {
  const byKey = uniqueIndex(categories, term => term.key);
  uniqueIndex(categories, term => term.termId);
  uniqueIndex(categories, term => term.slug);
  for (const term of categories) {
    if (term.parentId === 0) {
      if (term.parentKey !== undefined || term.eligibility !== 'hierarchy') throw new Error('Invalid top-level term');
      continue;
    }
    const parent = term.parentKey === undefined ? undefined : byKey.get(term.parentKey);
    if (!parent || parent.termId !== term.parentId || parent.eligibility !== 'hierarchy') {
      throw new Error('Unresolved or ineligible category parent');
    }
  }
  const checked = new Set<Category>();
  for (const term of categories) {
    const ancestry = new Set<Category>();
    for (let ancestor: Category | undefined = term; ancestor && !checked.has(ancestor);
      ancestor = ancestor.parentKey === undefined ? undefined : byKey.get(ancestor.parentKey)) {
      if (ancestry.has(ancestor)) throw new Error('Category ancestry cycle');
      ancestry.add(ancestor);
    }
    for (const ancestor of ancestry) checked.add(ancestor);
  }
  return byKey;
}
