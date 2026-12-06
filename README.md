# Design & Build Studio beta

Design a building, work through an estimate and keep the drawings, measurements and decisions together. Start with the supplied Shed example or create a blank project.

## Windows

Download the Windows x64 ZIP from [Releases](https://github.com/1regen/design-build-studio/releases). Extract the entire ZIP and double-click **Start Design Studio.cmd**. Your Projects opens in your default browser. The download includes Node.js, the Studio tools, the example model and estimate, and the teaching studies.

Open **User guide** for the drawing and estimating workflows. In a project's **More options**, choose **Send editable copy** to move your work, or **Create read-only review** to share selected results. The project tools and included references work offline. Accelerated drawing reading needs separately installed packs. Online AI depends on the reader and account configured for that device.

## Hosted beta

The editor and estimate run from the same reviewed runtime as the Windows release. Choose **Open Studio** on the public home page to start a private guest project. Choose **Keep this project** to retain it in an account and open it in another browser. The guest notice explains how long your browser can return to unclaimed work. Downloading Windows gives you a separate local Studio.

The Render Blueprint uses one web service and a 5 GB persistent disk. It serves the assigned Render URL and recognizes `studio.oneregeneration.life` once DNS and TLS are ready. Use the same address when returning to an unclaimed guest project. The image build verifies the archive named in `release.json` and checks each file against its manifest. The service saves project and account data under `STUDIO_HOSTED_DATA`.

Routine releases deploy from the `production` branch. After publishing an approved release, compare `/healthz` with the production commit and Studio edition. Check that `/download/windows` redirects to the same GitHub asset as `release.json`. Visitors with an existing Windows copy can extract a newer ZIP into a fresh application folder. Back up projects first. The Wix DNS record stays on the same Render service across these releases.
