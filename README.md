# Design & Build Studio beta

Design a building, work through an estimate and keep the drawings, measurements and decisions together. Start with the supplied Shed example or create a blank project.

## Windows

Download the Windows x64 ZIP from [Releases](https://github.com/1regen/design-build-studio/releases). Extract the entire ZIP and double-click **Start Design Studio.cmd**. Your Projects opens in your default browser. The download includes Node.js, the Studio tools, the example model and estimate, and the teaching studies.

Open **User guide** for the drawing and estimating workflows. In a project's **More options**, choose **Send editable copy** to move your work, or **Create read-only review** to share selected results. The project tools and included references work offline. Accelerated drawing reading needs separately installed packs. Online AI depends on the reader and account configured for that device.

## Hosted beta

The hosted edition uses the same reviewed runtime as the Windows release. The operator provides invitations for private project editing. Keep the invitation and your sign-in details private.

The hosted gateway version is `2026-12-06.hosted.1`. Its pre-deployment rehearsal used two accounts and three projects. Both users edited drawings and estimates, reopened their work after a server restart, and could access only their own projects. The hosted drawing rehearsal also verified a manual correction through its preview, application and reopening. A running service reports its gateway version at `/healthz`.

The Render Blueprint provisions one web service with a 5 GB persistent disk. The first deployment uses the assigned Render URL. After custom-domain DNS and TLS verification, set `STUDIO_ORIGIN` to the exact HTTPS origin used by testers. The image build verifies the release archive and its manifest before extracting the runtime. The service reads `STUDIO_PUBLIC_RUNTIME` and saves project and account data under `STUDIO_HOSTED_DATA`. Check `/healthz` after deployment. An operator can run `sh /app/start.sh --invite` from the service shell to issue an invitation.
