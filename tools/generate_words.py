import urllib.request
import os

def main():
    url = 'https://raw.githubusercontent.com/first20hours/google-10000-english/master/google-10000-english-no-swears.txt'
    print(f"Downloading from {url}...")
    try:
        response = urllib.request.urlopen(url)
        content = response.read().decode('utf-8')
    except Exception as e:
        print(f"Error downloading: {e}")
        return

    words = [w.strip().lower() for w in content.splitlines() if w.strip()]
    
    # Take the top 7000 words
    easy_words = words[:7000]
    print(f"Total words downloaded: {len(words)}, selected: {len(easy_words)}")
    
    target_path = os.path.join('src', 'easy_words.js')
    
    # Format as standard browser script declaring global EASY_WORDS
    with open(target_path, 'w', encoding='utf-8') as f:
        f.write("// Auto-generated 7000 most common English words\n")
        f.write("const EASY_WORDS = new Set([\n")
        for w in easy_words:
            # Escape just in case
            safe_w = w.replace('"', '\\"')
            f.write(f'  "{safe_w}",\n')
        f.write("]);\n")
        f.write("\nif (typeof module !== 'undefined') {\n  module.exports = EASY_WORDS;\n}\n")
        
    print(f"Successfully generated {target_path}")

if __name__ == '__main__':
    main()
