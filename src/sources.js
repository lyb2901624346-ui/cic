export const DEFAULT_SOURCES = [
  {
    id: "hn",
    type: "hn",
    name: "Hacker News",
    url: "https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=points%3E50&hitsPerPage=15",
    limit: 15,
  },
  {
    id: "huggingface",
    type: "rss",
    name: "Hugging Face Blog",
    url: "https://huggingface.co/blog/feed.xml",
    limit: 10,
  },
  {
    id: "simonwillison",
    type: "rss",
    name: "Simon Willison",
    url: "https://simonwillison.net/atom/everything/",
    limit: 10,
  },
];