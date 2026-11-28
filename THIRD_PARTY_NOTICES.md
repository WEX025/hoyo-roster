# Third-party notices

hoyo-roster is MIT licensed. Its direct runtime dependencies are installed separately. The release wheel includes their license texts under `.dist-info/licenses/`.

| Dependency | Version | License | Retained text |
|---|---|---|---|
| [portalocker](https://pypi.org/project/portalocker/3.2.0/) | 3.2.0 | BSD-3-Clause | `third_party/portalocker-LICENSE` |
| [platformdirs](https://pypi.org/project/platformdirs/4.5.0/) | 4.5.0 | MIT | `third_party/platformdirs-LICENSE` |
| [pywin32](https://pypi.org/project/pywin32/311/) | 311 on Windows | PSF with component notices | `third_party/pywin32-{win32,pythonwin,win32com,adodbapi}-LICENSE.txt` |

The pywin32 notices were taken from the CPython 3.12 win_amd64 wheel. Its distribution metadata lists PSF. The retained notices cover the win32 bindings, pythonwin, win32com, and adodbapi. hoyo-roster uses the Win32 filesystem and security bindings.

MiHoYo and HoYoverse services, brands, game names, and game assets are governed by their owners. The project's MIT license covers this repository.
