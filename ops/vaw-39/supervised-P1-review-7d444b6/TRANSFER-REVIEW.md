# VAW-39 transfer URL correction

[Master Gate offline release](https://app.plane.so/symphony-development/browse/VAW-39#comment-3884bd71-2f52-4598-b8b1-540f597a55e5)

The regression loads the private provider from this bundle and the storage module from certified application main `7402e775c952086493a4b38b08888c3d6c461e57`. It uses an in-process Graph fixture and never sends a network request. The fixture offers a synthetic capability, creates a zero-byte placeholder visible by exact name, and omits the placeholder from the folder listing.

Run from this bundle directory using Node 24 and an unchanged certified application checkout with dependencies installed.

```sh
node transfer-regression.mjs /absolute/path/to/certified/article-watcher
```

Node 24.14.1 with baseline provider from `34a5f150d9d80b29edb6dde3ebb021d3aa1d9910` exited 1. The canonical URL reached one fixture PUT. The noncanonical URL produced `VAW39_PROVIDER_SCOPE_DENIED`, surfaced as `Graph transfer outcome is uncertain`, and reached zero PUTs. Exact-name readback returned 0 bytes and the listing was empty.

With the correction, the same command exited 0. Each URL form reached one PUT, preserved the hierarchy and ownership assertions, and returned 696 bytes with SHA-256 `7bb89a628a029a16deac917dbe0e198297caa4ea0cf18eb91f7aa89571b28c1c`. The fixture rejected a changed query, changed path, wrong method, unapproved origin, reuse, Authorization, and Cookie. Accepted transfers used redirect mode `error` and no credential headers.

The provider uses the validated URL's `href` to register, find, consume, and send a transfer offer. The binding pins the corrected provider digest.

- Provider SHA-256 `1a5e9d132f16640f43f89a5f2234be7099308e8858c19dd516077c4e3f059333`
- Binding SHA-256 `e77e36a0eb3eff1e88b08901e395830413cb1188d2fe074135dd55bf2ced6481`
- Fixture SHA-256 `75cfdc8b09d122ab8c3a07a5b3b0631dcd36aca7f65094abecf640740b2c7170`

The retained live trace records URL presence and no observed PUT. It contains neither raw-equals-normalized evidence nor a provider rejection classification. The fixture proves the mismatch can produce those symptoms. The historical live rejection remains unclassified. This bundle is for independent review. No private runtime installation was replaced and no live or recovery operation was run.
