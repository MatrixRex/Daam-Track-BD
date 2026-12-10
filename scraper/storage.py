"""Price history storage: one Parquet file per year."""
import os

import pandas as pd

# The released frontend reads all years with one query: never add, rename or retype columns.
COLUMNS = ['date', 'name', 'price', 'unit', 'category', 'image']


def append_prices(data_dir, df_new, year):
    year_path = os.path.join(data_dir, "prices", f"year={year}")
    os.makedirs(year_path, exist_ok=True)
    parquet_file = os.path.join(year_path, "data.parquet")

    df_new = df_new[COLUMNS].astype({'price': 'float64'})
    if os.path.exists(parquet_file):
        print(f"Merging with existing database ({parquet_file})...")
        df_final = pd.concat([pd.read_parquet(parquet_file), df_new], ignore_index=True)
    else:
        print(f"Creating new database ({parquet_file})...")
        df_final = df_new

    # Duplicate protection on Date + Name + Unit
    df_final = df_final.drop_duplicates(subset=['date', 'name', 'unit'], keep='first')

    # Sort for DuckDB indexing optimization
    df_final = df_final.sort_values(by=['name', 'date'])

    df_final.to_parquet(parquet_file, index=False, compression='zstd', compression_level=19)
    print(f"Parquet database updated: {len(df_final)} total records.")
