# SquishScout on GitHub Pages

SquishScout lists UK NeeDoh products and checks shop websites for domain age, lookalike names and seller address inconsistencies. The GitHub Actions workflow builds a stock snapshot and deploys the static site.

## Publish on GitHub

1. Create a GitHub repository and push this folder's contents to its default branch. Include the hidden `.github/workflows/pages.yml` file.
2. In **Settings → Pages → Build and deployment**, choose **GitHub Actions** as the source.
3. In **Actions → Publish SquishScout**, select **Run workflow**. The deployment job shows the site's URL.

GitHub Pages generally publishes sites publicly, including sites from private repositories where Pages is available. Check the site's visibility before publishing. [GitHub Pages documentation](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

## Stock updates

The workflow is scheduled every five minutes, including while the site is closed. GitHub may delay scheduled runs. The site checks for a new snapshot every five minutes while open. The **Refresh** button reloads the latest published snapshot. **Run workflow** starts a new scan manually. [GitHub Actions schedule documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

The scan reads the product availability text and structured stock data on retailer pages. Listings whose pages cannot be read show **Check retailer** unless a retailer catalogue or dated report provides a reading. Old readings expire in the interface. Retailer restrictions can leave some pages unavailable.

The website checker runs in the browser. Domain age and public shop page checks use public services that may be unavailable for some sites. The address, listing title and location claim you enter are checked locally in your browser.

## Build locally

Use Node.js 24 or later.

```sh
npm ci
npm run build
python3 -m http.server 3000 --directory dist
```

Open `http://localhost:3000`. The local build includes saved product links. Run `npm run build:stock` to collect a fresh stock snapshot.
