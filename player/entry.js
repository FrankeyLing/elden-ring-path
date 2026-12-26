const params = new URLSearchParams(location.search);
if (params.has('review')) {
  const {review} = await import('./review.js');
  review(params.size === 1 ? params.get('review') : null);
} else {
  await import('./main.js');
}
