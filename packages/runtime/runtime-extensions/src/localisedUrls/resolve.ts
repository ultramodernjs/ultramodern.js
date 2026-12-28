import { normalisePathname, normalisePathPattern } from './normalise';

import {
  buildPathFromPattern,
  matchPathPattern,
  sortPatternsBySpecificity,
} from './patterns';

import type { LocalisedUrlPathMap, LocalisedUrlsMap } from './types';

type Candidate = {
  pattern: string;
  canonicalPattern: string;
  localisedUrlEntry: LocalisedUrlPathMap;
};

/** Candidates by pattern segment; the numbers are ranks, best match first. */
type SegmentNode = {
  static: Map<string, SegmentNode>;
  param?: SegmentNode;
  optionalParam?: SegmentNode;
  ends: number[];
  splats: number[];
};

type PatternIndex = { candidates: Candidate[]; root: SegmentNode };

const createNode = (): SegmentNode => ({
  static: new Map(),
  ends: [],
  splats: [],
});

const splitSegments = (path: string): string[] =>
  path.split('/').filter(Boolean);

const createPatternIndex = (
  languages: string[],
  localisedUrls: LocalisedUrlsMap,
): PatternIndex => {
  const canonicalCandidates = sortPatternsBySpecificity(
    Object.entries(localisedUrls).map(([pattern, localisedUrlEntry]) => ({
      pattern,
      localisedUrlEntry,
    })),
  );
  const candidates = sortPatternsBySpecificity(
    canonicalCandidates.flatMap(
      ({ pattern: canonicalPattern, localisedUrlEntry }) => {
        const sourcePatterns = new Set([
          canonicalPattern,
          ...languages
            .map(language => localisedUrlEntry[language])
            .filter(
              (pattern): pattern is string =>
                pattern !== undefined && pattern !== '',
            ),
        ]);
        return Array.from(sourcePatterns, pattern => ({
          pattern,
          canonicalPattern,
          localisedUrlEntry,
        }));
      },
    ),
  );

  const root = createNode();
  candidates.forEach(({ pattern }, rank) => {
    let node = root;
    for (const segment of splitSegments(normalisePathPattern(pattern))) {
      if (segment === '*') {
        node.splats.push(rank);
        return;
      }
      if (segment.startsWith(':')) {
        const kind = segment.endsWith('?') ? 'optionalParam' : 'param';
        node[kind] ??= createNode();
        node = node[kind];
        continue;
      }
      let child = node.static.get(segment);
      if (child === undefined) {
        child = createNode();
        node.static.set(segment, child);
      }
      node = child;
    }
    node.ends.push(rank);
  });

  return { candidates, root };
};

const collectRanks = (
  node: SegmentNode,
  segments: string[],
  position: number,
  ranks: number[],
): void => {
  ranks.push(...node.splats);
  if (node.optionalParam !== undefined) {
    collectRanks(node.optionalParam, segments, position, ranks);
  }
  const segment = segments[position];
  if (segment === undefined) {
    ranks.push(...node.ends);
    return;
  }
  for (const child of [
    node.static.get(segment),
    node.param,
    node.optionalParam,
  ]) {
    if (child !== undefined) {
      collectRanks(child, segments, position + 1, ranks);
    }
  }
};

// Every localised link resolves several paths per render, so the map is sorted
// once. URL strategies copy `languages` on each call: key by its contents.
const patternIndexes = new WeakMap<
  LocalisedUrlsMap,
  Map<string, PatternIndex>
>();

const getPatternIndex = (
  languages: string[],
  localisedUrls: LocalisedUrlsMap,
): PatternIndex => {
  let indexes = patternIndexes.get(localisedUrls);
  if (indexes === undefined) {
    indexes = new Map();
    patternIndexes.set(localisedUrls, indexes);
  }
  const key = languages.join('/');
  let index = indexes.get(key);
  if (index === undefined) {
    index = createPatternIndex(languages, localisedUrls);
    indexes.set(key, index);
  }
  return index;
};

const resolveLocalisedUrlPath = (
  pathname: string,
  languages: string[],
  localisedUrls: LocalisedUrlsMap,
  getTargetPattern: (candidate: Candidate) => string | undefined,
): string => {
  const normalizedPathname = normalisePathname(pathname);
  const { candidates, root } = getPatternIndex(languages, localisedUrls);
  const ranks: number[] = [];
  collectRanks(root, splitSegments(normalizedPathname), 0, ranks);

  for (const rank of ranks.sort((left, right) => left - right)) {
    const candidate = candidates[rank];
    if (candidate === undefined)
      throw new Error(`Invalid localised URL rank ${rank}`);
    const targetPattern = getTargetPattern(candidate);
    if (targetPattern === undefined || targetPattern === '') continue;
    const params = matchPathPattern(normalizedPathname, candidate.pattern);
    if (params !== null) {
      return buildPathFromPattern(targetPattern, params);
    }
  }

  return normalizedPathname;
};

export const resolveLocalisedPath = (
  pathname: string,
  targetLanguage: string,
  languages: string[],
  localisedUrls: LocalisedUrlsMap,
): string =>
  resolveLocalisedUrlPath(
    pathname,
    languages,
    localisedUrls,
    ({ localisedUrlEntry }) => localisedUrlEntry[targetLanguage],
  );

/**
 * Reverse-map language-specific pathnames back to language-agnostic
 * LocalisedUrlsMap keys.
 */
export const resolveCanonicalLocalisedPath = (
  pathname: string,
  languages: string[],
  localisedUrls: LocalisedUrlsMap,
): string =>
  resolveLocalisedUrlPath(
    pathname,
    languages,
    localisedUrls,
    ({ canonicalPattern }) => canonicalPattern,
  );
