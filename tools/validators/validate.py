"""Запуск из исходников без установки пакета."""
import sys

sys.dont_write_bytecode = True

from spec_validation.cli import main

if __name__ == "__main__":
    sys.exit(main())
